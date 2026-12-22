import { customerBrandingDomains, DEMO_PASSWORD, eq, memberships, users } from "@hosting-panel/database";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createControlPlaneApp, type ControlPlaneAppHandle } from "../src/index.js";

describe("dedicated panel login", () => {
  let app: ControlPlaneAppHandle;
  const host = "panel.beta.test";
  const login = async (email: string, address = host) => fetch(`${app.baseUrl}/v1/auth/login`, {
    method: "POST", headers: { "content-type": "application/json", "x-hp-panel-host": address },
    body: JSON.stringify({ email, password: DEMO_PASSWORD }),
  });
  const read = (token: string, path: string, address?: string) => fetch(`${app.baseUrl}/v1/${path}`, {
    headers: { Authorization: `Bearer ${token}`, ...(address ? { "x-hp-panel-host": address } : {}) },
  });

  beforeAll(async () => {
    app = await createControlPlaneApp({ seedPhase1: true, listen: true, port: 0, host: "127.0.0.1" });
    await app.dbClient.db.insert(customerBrandingDomains).values({
      organizationId: "org_beta", hostname: host, txtValue: "example_ownership_token",
      status: "active", checkedAt: new Date(), expiresAt: new Date(Date.now() + 3600000),
    });
  });
  afterAll(async () => { await app.close(); });

  it("serves the panel health probe only on the configured bridge address", async () => {
    vi.stubEnv("HP_API_INTERNAL_BIND_ADDRESS", "172.17.0.1");
    try {
      expect((await read("", "branding", "172.17.0.1")).status).toBe(200);
      expect((await read("", "branding", "172.17.0.2")).status).toBe(404);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("rejects other customers and unknown addresses before issuing a token", async () => {
    expect((await login("marco@acme.it")).status).toBe(401);
    expect((await login("elena@acme.it", "unknown.test")).status).toBe(404);
    const central = await login("elena@acme.it", "localhost");
    expect(central.status).toBe(200);
    const { data } = await central.json();
    const claims = await app.oidc.verifyAuthorizationHeader(`Bearer ${data.accessToken}`);
    expect(claims.email).toBe("elena@acme.it");
    expect(claims.displayName).toBeTruthy();
    expect((await (await read(data.accessToken, "me")).json()).data.memberships).toHaveLength(2);
    expect((await read(data.accessToken, "me", host)).status).toBe(401);
  });

  it.each(["名", '"'])("avoids duplicating large serialized names in central sessions (%s)", async (character) => {
    const email = "marco@acme.it";
    const name = character.repeat(200);
    await app.dbClient.db.update(users).set({ name }).where(eq(users.email, email));
    const { data } = await (await login(email, "localhost")).json();
    const claims = await app.oidc.verifyAuthorizationHeader(`Bearer ${data.accessToken}`);
    expect(claims.email).toBe(email);
    expect(claims.displayName).toBeUndefined();
    expect((await (await read(data.accessToken, "me")).json()).data.user.name).toBe(name);
  });

  it("limits the bearer itself to the live organization, even without forwarding headers", async () => {
    const loginResult = await login("elena@acme.it");
    expect(loginResult.status).toBe(200);
    const { data: { accessToken, panelOrganizationId } } = await loginResult.json();
    expect(panelOrganizationId).toBe("org_beta");
    const claims = await app.oidc.verifyAuthorizationHeader(`Bearer ${accessToken}`);
    expect(claims.email).toBeUndefined();
    expect(claims.displayName).toBeUndefined();
    const { data: me } = await (await read(accessToken, "me")).json();
    expect(me.user).toMatchObject({ email: "elena@acme.it", name: expect.any(String) });
    expect(me.memberships).toMatchObject([{ organizationId: "org_beta", role: "customer_collaborator" }]);
    expect((await read(accessToken, "organizations/org_beta/branding")).status).toBe(200);
    expect((await read(accessToken, "organizations/org_acme/sites")).status).toBe(404);
    expect((await read(accessToken, "admin/branding")).status).toBe(403);
    expect((await read(accessToken, "me", "localhost")).status).toBe(401);
    const db = app.dbClient.db;
    await db.update(memberships).set({ status: "revoked" }).where(eq(memberships.id, "mem_elena_beta"));
    expect((await read(accessToken, "me")).status).toBe(401);
    await db.update(memberships).set({ status: "active" }).where(eq(memberships.id, "mem_elena_beta"));
    await db.update(customerBrandingDomains).set({ status: "suspended" });
    expect((await read(accessToken, "me")).status).toBe(401);
    expect((await login("elena@acme.it")).status).toBe(404);
  });
});
