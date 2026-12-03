import { describe, expect, it } from "vitest";
import {
  AppStackImageResolveIpcRequestSchema,
  AppStackPullIpcRequestSchema,
  AppStackRegistryAuthSchema,
  FORBIDDEN_PUBLIC_DTO_KEYS,
  RegistryLoginCreateInputSchema,
  RegistryLoginDtoSchema,
  RegistryLoginRemovedDtoSchema,
  RegistryLoginReplaceInputSchema,
  RegistryLoginTestInputSchema,
  RegistryLoginTestResultDtoSchema,
  appStackImageRegistryHost,
  appStackRegistryLoginHostProblem,
  findForbiddenPublicDtoKeys,
  findPlaintextSecretKeys,
  redactSensitiveValue,
} from "../src/index.js";

const DIGEST = `sha256:${"a".repeat(64)}`;
const TOKEN = "SENTINEL-REGISTRY-TOKEN-0123456789";

describe("the registry host of an image name", () => {
  it.each([
    ["a Hub name with no registry part", "nginx", "docker.io"],
    ["a Hub name with a tag", "nginx:1.27", "docker.io"],
    ["a Hub name with a digest", `nginx@${DIGEST}`, "docker.io"],
    ["a Hub namespace", "library/nginx:1.27", "docker.io"],
    ["a Hub organisation", `bitnami/redis@${DIGEST}`, "docker.io"],
    ["docker.io written out", "docker.io/library/nginx", "docker.io"],
    ["index.docker.io, which Docker reads as Docker Hub", "index.docker.io/library/nginx", "docker.io"],
    ["a registry", "ghcr.io/owner/app", "ghcr.io"],
    ["a registry with a tag and a digest", `ghcr.io/owner/app:1.0@${DIGEST}`, "ghcr.io"],
    ["a registry with a port", "registry.example.com:5000/team/app:1.0", "registry.example.com:5000"],
    ["a registry in capitals, lowered", "GHCR.IO/Owner/app", "ghcr.io"],
    ["a single capital label, which Docker reads as a registry", "Registry/x", "registry"],
    ["localhost, which Docker reads as a registry", "localhost/x", "localhost"],
    ["localhost with a port", "localhost:5000/x", "localhost:5000"],
    ["a deep path", "registry.example.com/a/b/c/d", "registry.example.com"],
  ])("%s", (_, image, host) => {
    expect(appStackImageRegistryHost(image)).toBe(host);
  });

  it("is the part appStackImageRegistryProblem judges: an image the problem check refuses is refused for that host", () => {
    for (const image of ["127.0.0.1:5000/x", "registry.local/x", "10.0.0.5/x", "localhost/x"]) {
      expect(appStackImageRegistryHost(image)).toBe(image.slice(0, image.indexOf("/")));
    }
  });
});

describe("the host of a registry login", () => {
  it.each(["docker.io", "ghcr.io", "quay.io", "registry.example.com", "registry.example.com:5000", "eu.gcr.io"])("accepts %s", (host) => {
    expect(appStackRegistryLoginHostProblem(host)).toBeNull();
  });

  it.each([
    ["an empty string", ""],
    ["capitals", "GHCR.io"],
    ["a name with no dot, which an image name reads as a Hub namespace", "myregistry"],
    ["a path", "ghcr.io/owner"],
    ["a scheme", "https://ghcr.io"],
    ["a user part", "user@ghcr.io"],
    ["a space", "ghcr.io "],
    ["index.docker.io, which is written docker.io", "index.docker.io"],
    ["a name over 259 characters", `${"a".repeat(250)}.example.com`],
  ])("refuses %s as invalid", (_, host) => {
    expect(appStackRegistryLoginHostProblem(host)).toBe("invalid");
  });

  it.each(["localhost", "localhost:5000", "127.0.0.1:5000", "10.0.0.5", "registry.local", "registry.internal:5000", "nas.home.arpa"])(
    "refuses %s as not public",
    (host) => {
      expect(appStackRegistryLoginHostProblem(host)).toBe("registry_not_public");
    },
  );
});

describe("the login sent to the executor", () => {
  const auth = { host: "ghcr.io", username: "deploy-bot", token: TOKEN };

  it("takes a host, a username and a token and nothing else", () => {
    expect(AppStackRegistryAuthSchema.parse(auth)).toEqual(auth);
    expect(AppStackRegistryAuthSchema.safeParse({ ...auth, serveraddress: "ghcr.io" }).success).toBe(false);
    expect(AppStackRegistryAuthSchema.safeParse({ ...auth, password: "x" }).success).toBe(false);
    for (const key of ["host", "username", "token"] as const) {
      const { [key]: _removed, ...rest } = auth;
      expect(AppStackRegistryAuthSchema.safeParse(rest).success, key).toBe(false);
    }
  });

  it("refuses an empty or oversized field, a control character and a host that is not a public registry name", () => {
    const parse = (patch: Record<string, unknown>) => AppStackRegistryAuthSchema.safeParse({ ...auth, ...patch }).success;
    expect(parse({ username: "" })).toBe(false);
    expect(parse({ token: "" })).toBe(false);
    expect(parse({ username: "u".repeat(256) })).toBe(true);
    expect(parse({ username: "u".repeat(257) })).toBe(false);
    expect(parse({ token: "t".repeat(4096) })).toBe(true);
    expect(parse({ token: "t".repeat(4097) })).toBe(false);
    for (const control of ["\u0000", "\n", "\r", "\u007f"]) {
      expect(parse({ token: `abc${control}def` }), JSON.stringify(control)).toBe(false);
      expect(parse({ username: `abc${control}def` }), JSON.stringify(control)).toBe(false);
    }
    for (const host of ["", "GHCR.io", "myregistry", "localhost:5000", "127.0.0.1", "ghcr.io/x"]) expect(parse({ host }), host).toBe(false);
  });

  it("never echoes the token or the username in an issue", () => {
    const result = AppStackRegistryAuthSchema.safeParse({ ...auth, token: `${TOKEN}\u0000`, username: "SENTINEL-USER\n" });
    expect(result.success).toBe(false);
    const text = JSON.stringify(result.error?.issues) + String(result.error?.message);
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain("SENTINEL-USER");
  });

  it("is an optional strict field of the pull and of the lookup", () => {
    const lookup = { image: "ghcr.io/owner/app:1.0" };
    expect(AppStackImageResolveIpcRequestSchema.parse(lookup)).toEqual(lookup);
    expect(AppStackImageResolveIpcRequestSchema.parse({ ...lookup, registryAuth: auth })).toEqual({ ...lookup, registryAuth: auth });
    expect(AppStackImageResolveIpcRequestSchema.safeParse({ ...lookup, registryAuth: { ...auth, extra: 1 } }).success).toBe(false);
    expect(AppStackImageResolveIpcRequestSchema.safeParse({ ...lookup, registryAuth: { host: "ghcr.io" } }).success).toBe(false);
    expect(AppStackImageResolveIpcRequestSchema.safeParse({ ...lookup, login: auth }).success).toBe(false);

    const pullShape = AppStackPullIpcRequestSchema.shape;
    expect(Object.keys(pullShape).sort()).toEqual(["image", "plan", "registryAuth"]);
    expect(pullShape.registryAuth.safeParse(undefined).success).toBe(true);
    expect(pullShape.registryAuth.safeParse(auth).success).toBe(true);
    expect(pullShape.registryAuth.safeParse({ ...auth, extra: 1 }).success).toBe(false);
  });
});

describe("the token as a key of a public value", () => {
  it("is a forbidden DTO key, bare or inside registryAuth, in both spellings", () => {
    expect(FORBIDDEN_PUBLIC_DTO_KEYS).toContain("token");
    expect(FORBIDDEN_PUBLIC_DTO_KEYS).toContain("registryAuth");
    expect(findForbiddenPublicDtoKeys({ login: { token: "x", tokenSet: true } })).toEqual(["login.token"]);
    expect(findForbiddenPublicDtoKeys({ login: { registryAuth: { host: "ghcr.io", username: "u", token: "x" } } })).toEqual([
      "login.registryAuth",
      "login.registryAuth.token",
    ]);
    expect(findForbiddenPublicDtoKeys({ login: { registry_auth: { token: "x" } } })).toEqual(["login.registry_auth", "login.registry_auth.token"]);
  });

  it("keeps the flag of the admin DTO, tokenSet, out of the forbidden keys", () => {
    const dto = {
      id: "rlg_0123456789abcdef0123456789abcdef",
      host: "ghcr.io",
      username: "deploy-bot",
      tokenSet: true,
      publishedTemplateVersions: 2,
      updatedAt: "2026-12-03T10:00:00.000Z",
    };
    expect(RegistryLoginDtoSchema.parse(dto)).toEqual(dto);
    expect(findForbiddenPublicDtoKeys({ data: { logins: [dto] } })).toEqual([]);
    expect(findPlaintextSecretKeys({ data: { logins: [dto] } })).toEqual([]);
  });

  it("is redacted wherever a value with the key reaches the redactor", () => {
    expect(redactSensitiveValue({ registryAuth: { host: "ghcr.io", username: "u", token: TOKEN } })).toEqual({ registryAuth: "[REDACTED]" });
    expect(JSON.stringify(redactSensitiveValue({ details: { token: TOKEN } }))).not.toContain(TOKEN);
  });
});

describe("the admin schemas of a registry login", () => {
  const id = "rlg_0123456789abcdef0123456789abcdef";

  it("the DTO carries no token and no other key", () => {
    const dto = { id, host: "docker.io", username: "me", tokenSet: true, publishedTemplateVersions: 0, updatedAt: "2026-12-03T10:00:00.000Z" };
    expect(RegistryLoginDtoSchema.parse(dto)).toEqual(dto);
    expect(RegistryLoginDtoSchema.safeParse({ ...dto, token: TOKEN }).success).toBe(false);
    expect(RegistryLoginDtoSchema.safeParse({ ...dto, tokenSet: false }).success).toBe(false);
    expect(RegistryLoginDtoSchema.safeParse({ ...dto, publishedTemplateVersions: -1 }).success).toBe(false);
    expect(RegistryLoginDtoSchema.safeParse({ ...dto, updatedAt: "yesterday" }).success).toBe(false);
  });

  it("an add takes a host, a username and a token; the host is trimmed and lowered, the token is not echoed in an issue", () => {
    const parsed = RegistryLoginCreateInputSchema.parse({ host: "  GHCR.io ", username: " deploy-bot ", token: ` ${TOKEN}\n` });
    expect(parsed).toEqual({ host: "ghcr.io", username: "deploy-bot", token: TOKEN });
    for (const host of ["myregistry", "localhost:5000", "127.0.0.1", "ghcr.io/owner", "index.docker.io", ""]) {
      expect(RegistryLoginCreateInputSchema.safeParse({ host, username: "u", token: "t" }).success, host).toBe(false);
    }
    expect(RegistryLoginCreateInputSchema.safeParse({ host: "ghcr.io", username: "u", token: "t", extra: 1 }).success).toBe(false);
    expect(RegistryLoginCreateInputSchema.safeParse({ host: "ghcr.io", username: "u" }).success).toBe(false);
    expect(RegistryLoginCreateInputSchema.safeParse({ host: "ghcr.io", username: "u", token: "   " }).success).toBe(false);
    const bad = RegistryLoginCreateInputSchema.safeParse({ host: "ghcr.io", username: "u", token: `${TOKEN}\u0000` });
    expect(bad.success).toBe(false);
    expect(JSON.stringify(bad.error?.issues) + String(bad.error?.message)).not.toContain(TOKEN);
  });

  it("a replacement takes a username and a token and no host", () => {
    expect(RegistryLoginReplaceInputSchema.parse({ username: "me", token: TOKEN })).toEqual({ username: "me", token: TOKEN });
    expect(RegistryLoginReplaceInputSchema.safeParse({ host: "ghcr.io", username: "me", token: TOKEN }).success).toBe(false);
    expect(RegistryLoginReplaceInputSchema.safeParse({ username: "me" }).success).toBe(false);
    expect(RegistryLoginReplaceInputSchema.safeParse({ token: TOKEN }).success).toBe(false);
  });

  it("a test names one image, and the answer says whether the registry gave a digest", () => {
    expect(RegistryLoginTestInputSchema.parse({ image: " ghcr.io/owner/app:1.0 " })).toEqual({ image: "ghcr.io/owner/app:1.0" });
    expect(RegistryLoginTestInputSchema.safeParse({ image: "" }).success).toBe(false);
    expect(RegistryLoginTestInputSchema.safeParse({ image: "ghcr.io/owner/app", registryAuth: {} }).success).toBe(false);
    expect(RegistryLoginTestResultDtoSchema.parse({ ok: true, digest: DIGEST })).toEqual({ ok: true, digest: DIGEST });
    expect(RegistryLoginTestResultDtoSchema.parse({ ok: false, digest: null })).toEqual({ ok: false, digest: null });
    expect(RegistryLoginTestResultDtoSchema.safeParse({ ok: true, digest: "latest" }).success).toBe(false);
    expect(RegistryLoginTestResultDtoSchema.safeParse({ ok: true, digest: DIGEST, message: "x" }).success).toBe(false);
  });

  it("a removal answers the host and the count of published template versions that named it", () => {
    expect(RegistryLoginRemovedDtoSchema.parse({ id, host: "ghcr.io", publishedTemplateVersions: 3 })).toEqual({
      id,
      host: "ghcr.io",
      publishedTemplateVersions: 3,
    });
    expect(RegistryLoginRemovedDtoSchema.safeParse({ id, host: "ghcr.io" }).success).toBe(false);
  });
});
