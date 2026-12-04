import { randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import http from "node:http";
import { APP_STACK_FILES_OPS, type AppStackFilesOp, type IpcSigningKey } from "@hosting-panel/contracts";
import type { AppStackFilesRequest } from "@hosting-panel/executor-contracts";
import { afterEach, describe, expect, it } from "vitest";
import { ZodError } from "zod";
import { ExecutorIpcClientError, SignedDockerExecutorIpcClient } from "../src/index.js";

// ADR-0045: the files of an application answer as the files of a site do (#182). A change whose answer cannot be read is a
// lost answer; a read that cannot be read is an ordinary failed read.

const SIGNING_KEY: IpcSigningKey = { keyId: "hmac-v1", algorithm: "hmac-sha256", secret: "0123456789abcdef0123456789abcdef-app-files-unreadable" };
const CANARY = "CANARY-secret-7d21aa";
const REF = { stackId: "stk_0123456789abcdef", organizationId: "org_1", volumeKey: "data" };

const OPS: Readonly<Record<AppStackFilesOp, readonly ["lost" | "failed", AppStackFilesRequest]>> = {
  list: ["failed", { ...REF, op: "list", path: "" }],
  read: ["failed", { ...REF, op: "read", path: "a.txt", offset: 0, length: 16 }],
  write: ["lost", { ...REF, op: "write", path: "a.txt", uploadId: "upload_0123456789abcdef", offset: 0, dataBase64: "aGk=", final: true, overwrite: false }],
  mkdir: ["lost", { ...REF, op: "mkdir", path: "dir" }],
  move: ["lost", { ...REF, op: "move", from: "a.txt", to: "b.txt" }],
  delete: ["lost", { ...REF, op: "delete", paths: ["a.txt"] }],
};

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()?.();
});

async function answering(): Promise<{ client: SignedDockerExecutorIpcClient; answer(status: number, body: string): void; hits(): number; paths(): string[] }> {
  const socketPath = `/tmp/hp-exec-appfiles-${randomBytes(5).toString("hex")}.sock`;
  let next: readonly [number, string] = [200, "{}"];
  let hits = 0;
  const paths: string[] = [];
  const server = http.createServer((req, res) => {
    hits += 1;
    paths.push(`${req.method ?? ""} ${req.url ?? ""}`);
    req.resume();
    req.on("end", () => {
      res.writeHead(next[0], { "Content-Type": "application/json" });
      res.end(next[1]);
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()));
  cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(socketPath, { force: true });
  });
  return {
    client: new SignedDockerExecutorIpcClient({ signingKey: SIGNING_KEY, socketPath }),
    answer: (status, body) => {
      next = [status, body];
    },
    hits: () => hits,
    paths: () => paths,
  };
}

function verdict(err: unknown): string {
  if (err instanceof ZodError) return "ZodError";
  if (!(err instanceof ExecutorIpcClientError)) return `other: ${(err as Error).name}`;
  if (err.message.includes(CANARY) || JSON.stringify(err.details).includes(CANARY)) return "quotes the body";
  return `${err.code}/${String(err.ambiguousOutcome)}/${String(err.statusCode)}`;
}

const UNREADABLE: ReadonlyArray<readonly [number, string]> = [
  [200, "{}"],
  [200, ""],
  [200, JSON.stringify({ data: { [CANARY]: CANARY } })],
  [200, `not json ${CANARY}`],
  [500, ""],
  [500, `boom ${CANARY}`],
];

describe("an answer of the files of an application the client cannot read", () => {
  it("classifies every op the contract has", () => {
    expect(Object.keys(OPS).sort()).toEqual([...APP_STACK_FILES_OPS].sort());
  });

  it("is a lost answer for each change, sent once and never quoted", async () => {
    const s = await answering();
    for (const op of APP_STACK_FILES_OPS.filter((o) => OPS[o][0] === "lost")) {
      for (const [status, body] of UNREADABLE) {
        s.answer(status, body);
        const before = s.hits();
        const seen = await s.client.appStackFiles(OPS[op][1]).then(() => "resolved", verdict);
        expect([op, status, seen, s.hits() - before]).toEqual([op, status, "OPERATION_AMBIGUOUS/true/502", 1]);
      }
    }
  });

  it("is an ordinary failed read for each read, sent once and never quoted", async () => {
    const s = await answering();
    for (const op of APP_STACK_FILES_OPS.filter((o) => OPS[o][0] === "failed")) {
      for (const [status, body] of UNREADABLE) {
        s.answer(status, body);
        const before = s.hits();
        const seen = await s.client.appStackFiles(OPS[op][1]).then(() => "resolved", verdict);
        expect(seen, `${op} ${String(status)}`).toMatch(/^(ZodError|INTERNAL_ERROR\/false\/\d+)$/);
        expect(s.hits() - before).toBe(1);
      }
    }
  });

  it("asks the executor's own route, and a stated refusal stays a sure refusal", async () => {
    const s = await answering();
    s.answer(409, JSON.stringify({ error: { code: "RESOURCE_LOCKED", message: "refused", requestId: "req-1", details: [{ field: "stack", reason: "STACK_BUSY" }] } }));
    for (const op of APP_STACK_FILES_OPS) {
      const err = await s.client.appStackFiles(OPS[op][1]).then(() => null, (e: unknown) => e as ExecutorIpcClientError);
      expect([op, err?.ambiguousOutcome]).toEqual([op, false]);
    }
    expect([...new Set(s.paths())]).toEqual(["POST /v1/app-stacks/files"]);
  });
});
