import http from "node:http";
import { createErrorEnvelope, type ErrorCode, type IpcSigningKey } from "@hosting-panel/contracts";
import { SignedDockerExecutorIpcClient } from "@hosting-panel/docker-executor";

// Issue #202: the executor does a change and its answer cannot be read. The simulator answers a call without ever
// failing that way, so a test sends the call through the real client to a server that gives the simulator's answer,
// except for the calls `garble` picks: the simulator does the work and the answer is not JSON. What the API then sees
// is what the client really raises, not what a fake thinks it raises.

const SIGNING_KEY: IpcSigningKey = { keyId: "hmac-v1", algorithm: "hmac-sha256", secret: "qa-only-ipc-key-0123456789abcdef0123456789" };

export const UNREADABLE_BODY = "not json: the proxy fell over";

/** The paths of the three calls #202 marks. */
export type UnreadablePath = "/v1/backups" | "/v1/ingress/manual-tls" | "/v1/jobs/run";

export interface UnreadableExecutor {
  /** The real client, whose three calls the test installs on the simulator. */
  readonly client: SignedDockerExecutorIpcClient;
  /** How many answers were made unreadable so far. */
  garbled(): number;
  /** Every request the server got, in order: its path and the request's action (or job kind). */
  readonly seen: ReadonlyArray<readonly [UnreadablePath, string]>;
  stop(): Promise<void>;
}

interface Simulator {
  backups(req: never): Promise<unknown>;
  manualTls(req: never): Promise<unknown>;
  runSiteJob(req: never): Promise<unknown>;
}

/**
 * Starts the server over `sim`'s own calls as they are now (taken before the test replaces them with the client's).
 * `garble(path, body)` says whether the answer of this request is made unreadable after the simulator did the work.
 */
export async function startUnreadableExecutor(
  sim: Simulator,
  garble: (path: UnreadablePath, body: Record<string, unknown>) => boolean,
): Promise<UnreadableExecutor> {
  const work: Record<UnreadablePath, (body: never) => Promise<unknown>> = {
    "/v1/backups": sim.backups.bind(sim),
    "/v1/ingress/manual-tls": sim.manualTls.bind(sim),
    "/v1/jobs/run": sim.runSiteJob.bind(sim),
  };
  let garbled = 0;
  const seen: Array<readonly [UnreadablePath, string]> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      void (async () => {
        try {
          const path = req.url as UnreadablePath;
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
          seen.push([path, String(body["action"] ?? body["kind"])]);
          const result = await work[path](body as never);
          res.writeHead(200, { "Content-Type": "application/json" });
          if (garble(path, body)) {
            garbled += 1;
            res.end(UNREADABLE_BODY);
            return;
          }
          res.end(JSON.stringify({ data: result }));
        } catch (err) {
          // A refusal of the simulator is a refusal the client can read, whatever it says: it stays one.
          const code = (err as { code?: unknown }).code;
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify(createErrorEnvelope({ code: (typeof code === "string" ? code : "INTERNAL_ERROR") as ErrorCode, message: "refused", requestId: "req-1" })));
        }
      })();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as { port: number }).port;
  return {
    client: new SignedDockerExecutorIpcClient({ signingKey: SIGNING_KEY, transport: "loopback-test", port }),
    garbled: () => garbled,
    seen,
    stop: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
