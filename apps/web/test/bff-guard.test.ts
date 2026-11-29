import { describe, expect, it } from "vitest";
import { validateCsrfAndOrigin, validateOrigin } from "@/lib/bff-guard";
import type { SessionData } from "@/lib/session";

const session = { accessToken: "tok", csrfToken: "SENTINEL-csrf" } as SessionData;
// Behind the proxy Next builds the request URL from X-Forwarded-Proto, so it reads https while the host stays the server's own.
const BEHIND_PROXY = "https://localhost:3000/api/x";
const req = (headers: Record<string, string>, url = "http://localhost:3000/api/x") =>
  new Request(url, { method: "POST", headers: { "X-CSRF-Token": "SENTINEL-csrf", ...headers } });
const body = async (res: Response | null) => {
  expect(res).not.toBeNull();
  const json = await res!.json();
  return { status: res!.status, code: json.error.code as string, message: json.error.message as string };
};
// Reads the answer once, so a test can look at its body and its details together.
const answerOf = async (res: Response | null) => {
  expect(res).not.toBeNull();
  const json = await res!.json();
  return {
    status: res!.status,
    code: json.error.code as string,
    message: json.error.message as string,
    details: json.error.details as { field?: string; reason?: string }[],
  };
};
const FOREIGN = { status: 403, code: "PERMISSION_DENIED", message: "Origine della richiesta non consentita" };

describe("validateCsrfAndOrigin", () => {
  it("lets through the same origin (any case), no Origin, a matching Host or forwarded host", () => {
    for (const headers of <Record<string, string>[]>[
      { Origin: "http://localhost:3000" },
      { Origin: "HTTP://LOCALHOST:3000" },
      {},
    ]) {
      expect(validateCsrfAndOrigin(req(headers), session)).toBeNull();
    }
    for (const headers of <Record<string, string>[]>[
      { Origin: "https://panel.example.test", Host: "panel.example.test" },
      { Origin: "https://panel.example.test", "X-Forwarded-Host": "panel.example.test" },
    ]) {
      expect(validateCsrfAndOrigin(req(headers, BEHIND_PROXY), session)).toBeNull();
    }
  });

  it("refuses no session with 401", async () => {
    expect((await body(validateCsrfAndOrigin(req({}), null))).status).toBe(401);
  });

  it("refuses a foreign origin with 403", async () => {
    expect(await body(validateCsrfAndOrigin(req({ Origin: "http://evil.example.test" }), session))).toEqual(FOREIGN);
  });

  it("refuses an Origin that is no URL (null from a sandboxed frame, or rubbish) like a foreign one, without throwing", async () => {
    for (const origin of ["null", "::not a url::"]) {
      expect(await body(validateCsrfAndOrigin(req({ Origin: origin }), session))).toEqual(FOREIGN);
    }
  });

  it("checks the origin before the CSRF token", async () => {
    expect(await body(validateCsrfAndOrigin(req({ Origin: "null", "X-CSRF-Token": "bad" }), session))).toEqual(FOREIGN);
  });

  it("refuses a missing or wrong CSRF token with 403", async () => {
    const missing = new Request("http://localhost:3000/api/x", { method: "POST", headers: { Origin: "http://localhost:3000" } });
    expect(await body(validateCsrfAndOrigin(missing, session))).toEqual({
      status: 403,
      code: "PERMISSION_DENIED",
      message: "Intestazione X-CSRF-Token mancante",
    });
    expect(await body(validateCsrfAndOrigin(req({ "X-CSRF-Token": "bad" }), session))).toEqual({
      status: 403,
      code: "PERMISSION_DENIED",
      message: "Token CSRF non valido o non corrispondente",
    });
  });

  // A token the page sent that is not the session's any more (a new sign-in in another tab) is told from a request with no token.
  it("names a token that is not the session's as stale, with the same code, status and message as before", async () => {
    const answer = await answerOf(validateCsrfAndOrigin(req({ "X-CSRF-Token": "from-the-old-sign-in" }), session));
    expect(answer).toMatchObject({ status: 403, code: "PERMISSION_DENIED", message: "Token CSRF non valido o non corrispondente" });
    expect(answer.details).toHaveLength(1);
    expect(answer.details[0]).toMatchObject({ field: "X-CSRF-Token", reason: "csrf_token_stale" });
  });

  it("names no stale token when none was sent, when the Origin is foreign or when there is no session", async () => {
    const missing = new Request("http://localhost:3000/api/x", { method: "POST", headers: { Origin: "http://localhost:3000" } });
    expect(await answerOf(validateCsrfAndOrigin(missing, session))).toMatchObject({ status: 403, details: [] });
    expect((await answerOf(validateCsrfAndOrigin(req({ "X-CSRF-Token": "" }), session))).details).toEqual([]);
    // The origin is checked first: a cross-site caller learns nothing about the session's token, stale or not.
    for (const token of ["from-the-old-sign-in", "SENTINEL-csrf"]) {
      const foreign = await answerOf(validateCsrfAndOrigin(req({ Origin: "http://evil.example.test", "X-CSRF-Token": token }), session));
      expect(foreign).toEqual({ ...FOREIGN, details: [] });
    }
    // The session is checked before everything: with none, a token is no more than a token.
    const anonymous = await answerOf(validateCsrfAndOrigin(req({ "X-CSRF-Token": "from-the-old-sign-in" }), null));
    expect(anonymous).toMatchObject({ status: 401, code: "UNAUTHENTICATED", details: [] });
  });
});

// The routes that work without a session (sign-in, sign-out, password reset) have no CSRF token to rely on.
describe("validateOrigin", () => {
  const post = (headers: Record<string, string>, url = "http://localhost:3000/api/session/login") =>
    new Request(url, { method: "POST", headers });
  const postBehindProxy = (headers: Record<string, string>) => post(headers, "https://localhost:3000/api/session/login");

  it("lets through the same origin, a matching Host or forwarded host, also when the Origin is required", () => {
    expect(validateOrigin(post({ Origin: "http://localhost:3000" }), { required: true })).toBeNull();
    for (const headers of <Record<string, string>[]>[
      { Origin: "https://panel.example.test", Host: "panel.example.test" },
      { Origin: "https://panel.example.test", "X-Forwarded-Host": "panel.example.test" },
    ]) {
      expect(validateOrigin(postBehindProxy(headers), { required: true })).toBeNull();
    }
  });

  // The developer launcher serves plain http: the browser's Origin is the host it typed, the request URL says localhost.
  it("lets through an http Origin on the Host of an http request, the way the developer launcher is reached", () => {
    expect(validateOrigin(post({ Origin: "http://127.0.0.1:3000", Host: "127.0.0.1:3000" }), { required: true })).toBeNull();
  });

  // Only a page served over plain http can send this one, so it is no panel page when the panel is served over https.
  it("refuses an http Origin of the panel's own host on an https request, with either header", async () => {
    for (const headers of <Record<string, string>[]>[
      { Origin: "http://panel.example.test", Host: "panel.example.test" },
      { Origin: "http://panel.example.test", "X-Forwarded-Host": "panel.example.test" },
    ]) {
      expect(await body(validateOrigin(postBehindProxy(headers), { required: true }))).toEqual(FOREIGN);
      expect(await body(validateCsrfAndOrigin(req(headers, BEHIND_PROXY), session))).toEqual(FOREIGN);
    }
  });

  it("refuses a foreign Origin and an Origin that is no URL with 403", async () => {
    for (const origin of ["http://evil.example.test", "null", "::not a url::"]) {
      expect(await body(validateOrigin(post({ Origin: origin }), { required: true }))).toEqual(FOREIGN);
    }
  });

  it("refuses a missing Origin when it is required; otherwise lets it through as the CSRF guard does", async () => {
    expect(await body(validateOrigin(post({}), { required: true }))).toEqual({
      status: 403,
      code: "PERMISSION_DENIED",
      message: "Intestazione Origin mancante",
    });
    expect(validateOrigin(post({}))).toBeNull();
  });
});
