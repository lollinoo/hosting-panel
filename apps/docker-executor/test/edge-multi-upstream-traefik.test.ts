import { lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ExecutorCodedError,
  TraefikIngressFileManager,
  buildEdgeMultiUpstreamTraefikYaml,
  type EdgeMultiUpstreamRouteInput,
} from "../src/index.js";

const cleanup: string[] = [];

afterEach(async () => {
  for (const dir of cleanup.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempIngressRoot(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hp-edge-routes-"));
  cleanup.push(dir);
  return path.join(dir, "ingress");
}

function makeBaseInput(overrides: Partial<EdgeMultiUpstreamRouteInput> = {}): EdgeMultiUpstreamRouteInput {
  return {
    routeKey: "site_alpha",
    hostnames: ["alpha.example.it"],
    upstreams: [
      { hostId: "node_w1", wireguardIp: "10.200.0.11", port: 18080 },
      { hostId: "node_w2", wireguardIp: "10.200.0.12", port: 18080 },
    ],
    ...overrides,
  };
}

describe("buildEdgeMultiUpstreamTraefikYaml", () => {
  it("renders valid 2-upstream WireGuard route YAML with static TLS and <5s healthCheck defaults", () => {
    const yaml = buildEdgeMultiUpstreamTraefikYaml(makeBaseInput());

    expect(yaml).toBe(
      [
        "# Managed by hp-docker-executor for edge route site_alpha — DO NOT EDIT",
        '# @hp-edge-hosts ["alpha.example.it"]',
        "http:",
        "  routers:",
        "    edge_site_alpha_http:",
        "      entryPoints:",
        '        - "web"',
        '      rule: "Host(`alpha.example.it`)"',
        '      service: "edge_site_alpha"',
        "      middlewares:",
        '        - "edge_site_alpha_https_redirect"',
        "    edge_site_alpha_https:",
        "      entryPoints:",
        '        - "websecure"',
        '      rule: "Host(`alpha.example.it`)"',
        '      service: "edge_site_alpha"',
        "      tls: {}",
        "  middlewares:",
        "    edge_site_alpha_https_redirect:",
        "      redirectScheme:",
        "        scheme: https",
        "        permanent: true",
        "  services:",
        "    edge_site_alpha:",
        "      loadBalancer:",
        "        passHostHeader: true",
        "        servers:",
        '          - url: "http://10.200.0.11:18080"',
        '          - url: "http://10.200.0.12:18080"',
        "        healthCheck:",
        '          path: "/"',
        '          interval: "2s"',
        '          timeout: "1s"',
        "",
      ].join("\n"),
    );
    expect(yaml).not.toContain("certResolver");
  });

  it("renders 3-upstream WireGuard route with weights, custom healthCheck, and priority 1000 ACME HTTP-01 router", () => {
    const yaml = buildEdgeMultiUpstreamTraefikYaml(
      makeBaseInput({
        routeKey: "app-ha-01",
        hostnames: ["www.shop.example.it", "shop.example.it"],
        upstreams: [
          { hostId: "worker_c", wireguardIp: "100.64.10.3", port: 19000, weight: 1 },
          { hostId: "worker_a", wireguardIp: "172.16.5.10", port: 19000, weight: 3 },
          { hostId: "worker_b", wireguardIp: "192.168.50.20", port: 19000, weight: 2 },
        ],
        healthCheckPath: "/healthz?ready=1",
        healthCheckIntervalSec: 2,
        healthCheckTimeoutSec: 1,
        acmeControlPlaneUpstreamUrl: "http://10.200.0.1:8080",
      }),
    );

    expect(yaml).toBe(
      [
        "# Managed by hp-docker-executor for edge route app-ha-01 — DO NOT EDIT",
        '# @hp-edge-hosts ["shop.example.it","www.shop.example.it"]',
        "http:",
        "  routers:",
        "    edge_app-ha-01_acme:",
        "      entryPoints:",
        '        - "web"',
        "      priority: 1000",
        '      rule: "(Host(`shop.example.it`) || Host(`www.shop.example.it`)) && PathPrefix(`/.well-known/acme-challenge/`)"',
        '      service: "edge_app-ha-01_acme"',
        "    edge_app-ha-01_http:",
        "      entryPoints:",
        '        - "web"',
        '      rule: "Host(`shop.example.it`) || Host(`www.shop.example.it`)"',
        '      service: "edge_app-ha-01"',
        "      middlewares:",
        '        - "edge_app-ha-01_https_redirect"',
        "    edge_app-ha-01_https:",
        "      entryPoints:",
        '        - "websecure"',
        '      rule: "Host(`shop.example.it`) || Host(`www.shop.example.it`)"',
        '      service: "edge_app-ha-01"',
        "      tls: {}",
        "  middlewares:",
        "    edge_app-ha-01_https_redirect:",
        "      redirectScheme:",
        "        scheme: https",
        "        permanent: true",
        "  services:",
        "    edge_app-ha-01:",
        "      loadBalancer:",
        "        passHostHeader: true",
        "        servers:",
        '          - url: "http://172.16.5.10:19000"',
        "            weight: 3",
        '          - url: "http://192.168.50.20:19000"',
        "            weight: 2",
        '          - url: "http://100.64.10.3:19000"',
        "            weight: 1",
        "        healthCheck:",
        '          path: "/healthz?ready=1"',
        '          interval: "2s"',
        '          timeout: "1s"',
        "    edge_app-ha-01_acme:",
        "      loadBalancer:",
        "        passHostHeader: true",
        "        servers:",
        '          - url: "http://10.200.0.1:8080"',
        "",
      ].join("\n"),
    );
    expect(yaml).not.toContain("certResolver");
  });

  it("supports single-host ACME HTTP-01 rule, https ACME upstream, and forceHttps: false", () => {
    const yaml = buildEdgeMultiUpstreamTraefikYaml(
      makeBaseInput({
        hostnames: ["Only.Example.IT"],
        acmeControlPlaneUpstreamUrl: "https://100.127.255.10:8443",
        forceHttps: false,
      }),
    );

    expect(yaml).toContain(
      '      rule: "Host(`only.example.it`) && PathPrefix(`/.well-known/acme-challenge/`)"',
    );
    expect(yaml).toContain('          - url: "https://100.127.255.10:8443"');
    expect(yaml).not.toContain("redirectScheme");
    expect(yaml).not.toContain("middlewares:");
    expect(yaml).toContain("      tls: {}");
  });

  it("produces deterministic output when hostnames or upstreams are permuted", () => {
    const first = buildEdgeMultiUpstreamTraefikYaml(
      makeBaseInput({
        hostnames: ["b.example.it", "a.example.it"],
        upstreams: [
          { hostId: "n1", wireguardIp: "10.200.0.10", port: 18080 },
          { hostId: "n2", wireguardIp: "10.200.0.20", port: 18080 },
        ],
      }),
    );
    const second = buildEdgeMultiUpstreamTraefikYaml(
      makeBaseInput({
        hostnames: ["a.example.it", "b.example.it"],
        upstreams: [
          { hostId: "n2", wireguardIp: "10.200.0.20", port: 18080 },
          { hostId: "n1", wireguardIp: "10.200.0.10", port: 18080 },
        ],
      }),
    );
    expect(second).toBe(first);
  });

  it("accepts reserved upstream port boundaries 18000 and 27999", () => {
    const yaml = buildEdgeMultiUpstreamTraefikYaml(
      makeBaseInput({
        upstreams: [
          { hostId: "w1", wireguardIp: "10.200.0.11", port: 18000 },
          { hostId: "w2", wireguardIp: "10.200.0.12", port: 27999 },
        ],
      }),
    );
    expect(yaml).toContain('          - url: "http://10.200.0.11:18000"');
    expect(yaml).toContain('          - url: "http://10.200.0.12:27999"');
  });

  describe("adversarial security rejections", () => {
    it.each([22, 80, 4000, 8080, 17999, 28000])(
      "rejects upstream port %s outside 18000..27999 with HOST_POLICY_DENIED",
      (badPort) => {
        expect(() =>
          buildEdgeMultiUpstreamTraefikYaml(
            makeBaseInput({
              upstreams: [{ hostId: "node_1", wireguardIp: "10.200.0.11", port: badPort }],
            }),
          ),
        ).toThrow(
          expect.objectContaining({
            code: "HOST_POLICY_DENIED",
            message: "Upstream port must be between 18000 and 27999",
          }),
        );
      },
    );

    it.each([
      ["cloud metadata IP 169.254.169.254", "169.254.169.254"],
      ["link-local IP 169.254.0.1", "169.254.0.1"],
      ["public DNS IP 8.8.8.8", "8.8.8.8"],
      ["public IP 203.0.113.10", "203.0.113.10"],
      ["loopback 127.0.0.1", "127.0.0.1"],
      ["unspecified 0.0.0.0", "0.0.0.0"],
      ["adjacent non-RFC1918 172.15.255.255", "172.15.255.255"],
      ["adjacent non-RFC1918 172.32.0.1", "172.32.0.1"],
      ["adjacent non-CGNAT 100.63.255.255", "100.63.255.255"],
      ["adjacent non-CGNAT 100.128.0.1", "100.128.0.1"],
      ["adjacent non-RFC1918 192.169.1.1", "192.169.1.1"],
      ["IPv6 loopback ::1", "::1"],
      ["IPv4-mapped IPv6 ::ffff:10.0.0.1", "::ffff:10.0.0.1"],
      ["leading zero octal trick 010.0.0.1", "010.0.0.1"],
      ["URL/injection in wireguardIp", "10.0.0.1:18080\n  evil: true"],
    ])("rejects forbidden upstream %s", (_label, badIp) => {
      expect(() =>
        buildEdgeMultiUpstreamTraefikYaml(
          makeBaseInput({
            upstreams: [{ hostId: "node_1", wireguardIp: badIp, port: 18080 }],
          }),
        ),
      ).toThrowError(ExecutorCodedError);
    });

    it.each([
      ["Traefik rule backtick injection", "foo.com`) || Host(`evil.com"],
      ["Traefik rule OR injection", "foo.com` || Host(`evil.com"],
      ["YAML newline injection", "foo.com\n      service: evil"],
      ["YAML double-quote injection", 'foo.com" evil'],
      ["leading/trailing whitespace", " foo.com"],
      ["trailing dot", "foo.com."],
      ["wildcard hostname", "*.foo.com"],
      ["IPv4 literal as hostname", "10.0.0.1"],
      ["cloud metadata IP as hostname", "169.254.169.254"],
      ["empty hostname", ""],
    ])("rejects malicious hostname: %s", (_label, badHost) => {
      expect(() =>
        buildEdgeMultiUpstreamTraefikYaml(makeBaseInput({ hostnames: [badHost] })),
      ).toThrowError(ExecutorCodedError);
    });

    it.each([
      "../pwn",
      "..\\pwn",
      "a/b",
      "a.b",
      "UPPER",
      "-leading-dash",
      "_leading_underscore",
      "",
      "a".repeat(65),
      "bad\nkey",
    ])("rejects unsafe routeKey '%s'", (badKey) => {
      expect(() =>
        buildEdgeMultiUpstreamTraefikYaml(makeBaseInput({ routeKey: badKey })),
      ).toThrowError(ExecutorCodedError);
    });

    it.each([
      "healthz",
      "/health\nevil: true",
      "/health\r\nevil",
      '/health"evil',
      "/health'evil",
      "/health`evil",
      "/health with space",
      "/health#fragment",
      "/health/../secret",
      "",
    ])("rejects unsafe healthCheckPath '%s'", (badPath) => {
      expect(() =>
        buildEdgeMultiUpstreamTraefikYaml(makeBaseInput({ healthCheckPath: badPath })),
      ).toThrowError(ExecutorCodedError);
    });

    it.each([
      "http://10.200.0.1:8080\n  evil: true",
      'http://10.200.0.1:8080"evil',
      "http://10.200.0.1:8080/path",
      "http://10.200.0.1:8080?x=1",
      "http://user:pass@10.200.0.1:8080",
      "http://169.254.169.254:80",
      "http://8.8.8.8:8080",
      "http://127.0.0.1:3000",
      "http://control-plane.internal:8080",
      "http://10.200.0.1",
      "http://10.200.0.1:0",
      "http://10.200.0.1:65536",
      "ftp://10.200.0.1:21",
      "unix:///var/run/docker.sock",
      "",
    ])("rejects unsafe acmeControlPlaneUpstreamUrl '%s'", (badUrl) => {
      expect(() =>
        buildEdgeMultiUpstreamTraefikYaml(
          makeBaseInput({ acmeControlPlaneUpstreamUrl: badUrl }),
        ),
      ).toThrowError(ExecutorCodedError);
    });

    it("rejects empty upstreams, empty hostnames, duplicates, and invalid numeric bounds", () => {
      expect(() => buildEdgeMultiUpstreamTraefikYaml(makeBaseInput({ upstreams: [] }))).toThrow(
        expect.objectContaining({ code: "VALIDATION_ERROR" }),
      );
      expect(() => buildEdgeMultiUpstreamTraefikYaml(makeBaseInput({ hostnames: [] }))).toThrow(
        expect.objectContaining({ code: "VALIDATION_ERROR" }),
      );
      expect(() =>
        buildEdgeMultiUpstreamTraefikYaml(
          makeBaseInput({ hostnames: ["app.example.it", "APP.EXAMPLE.IT"] }),
        ),
      ).toThrow(expect.objectContaining({ code: "VALIDATION_ERROR" }));
      expect(() =>
        buildEdgeMultiUpstreamTraefikYaml(
          makeBaseInput({
            upstreams: [
              { hostId: "w1", wireguardIp: "10.200.0.11", port: 18080 },
              { hostId: "w2", wireguardIp: "10.200.0.11", port: 18080 },
            ],
          }),
        ),
      ).toThrow(expect.objectContaining({ code: "VALIDATION_ERROR" }));
      expect(() =>
        buildEdgeMultiUpstreamTraefikYaml(
          makeBaseInput({
            upstreams: [{ hostId: "w1", wireguardIp: "10.200.0.11", port: 0 }],
          }),
        ),
      ).toThrow(expect.objectContaining({ code: "VALIDATION_ERROR" }));
      expect(() =>
        buildEdgeMultiUpstreamTraefikYaml(
          makeBaseInput({
            upstreams: [{ hostId: "w1", wireguardIp: "10.200.0.11", port: 65536 }],
          }),
        ),
      ).toThrow(expect.objectContaining({ code: "VALIDATION_ERROR" }));
      expect(() =>
        buildEdgeMultiUpstreamTraefikYaml(
          makeBaseInput({
            upstreams: [{ hostId: "w1", wireguardIp: "10.200.0.11", port: 18080, weight: 0 }],
          }),
        ),
      ).toThrow(expect.objectContaining({ code: "VALIDATION_ERROR" }));
      expect(() =>
        buildEdgeMultiUpstreamTraefikYaml(
          makeBaseInput({ healthCheckIntervalSec: 0 }),
        ),
      ).toThrow(expect.objectContaining({ code: "VALIDATION_ERROR" }));
      expect(() =>
        buildEdgeMultiUpstreamTraefikYaml(
          makeBaseInput({ healthCheckIntervalSec: 31 }),
        ),
      ).toThrow(expect.objectContaining({ code: "VALIDATION_ERROR" }));
      expect(() =>
        buildEdgeMultiUpstreamTraefikYaml(
          makeBaseInput({ healthCheckTimeoutSec: 0 }),
        ),
      ).toThrow(expect.objectContaining({ code: "VALIDATION_ERROR" }));
      expect(() =>
        buildEdgeMultiUpstreamTraefikYaml(
          makeBaseInput({ healthCheckTimeoutSec: 11 }),
        ),
      ).toThrow(expect.objectContaining({ code: "VALIDATION_ERROR" }));
      expect(() =>
        buildEdgeMultiUpstreamTraefikYaml(
          makeBaseInput({ healthCheckIntervalSec: 2, healthCheckTimeoutSec: 3 }),
        ),
      ).toThrow(expect.objectContaining({ code: "VALIDATION_ERROR" }));
    });
  });
});

describe("TraefikIngressFileManager edge multi-upstream persistence", () => {
  it("atomically writes edge_<routeKey>.yml, skips unchanged bytes, updates, and removes", async () => {
    const root = await makeTempIngressRoot();
    const manager = new TraefikIngressFileManager(root);
    const yaml = buildEdgeMultiUpstreamTraefikYaml(makeBaseInput({ routeKey: "edge_site_1" }));

    const first = await manager.writeEdgeMultiUpstreamRoutes("edge_site_1", yaml);
    expect(first).toEqual({ changed: true });

    const filePath = manager.getEdgeDynamicFilePath("edge_site_1");
    expect(filePath).toBe(path.join(root, "dynamic", "edge_edge_site_1.yml"));
    expect(await readFile(filePath, "utf8")).toBe(yaml);
    expect((await stat(filePath)).mode & 0o777).toBe(0o644);
    expect(await readdir(path.join(root, "dynamic"))).toEqual(["edge_edge_site_1.yml"]);

    const inodeBefore = (await stat(filePath)).ino;
    const second = await manager.writeEdgeMultiUpstreamRoutes("edge_site_1", yaml);
    expect(second).toEqual({ changed: false });
    expect((await stat(filePath)).ino).toBe(inodeBefore);

    const updatedYaml = buildEdgeMultiUpstreamTraefikYaml(
      makeBaseInput({
        routeKey: "edge_site_1",
        acmeControlPlaneUpstreamUrl: "http://10.200.0.1:8080",
      }),
    );
    const third = await manager.writeEdgeMultiUpstreamRoutes("edge_site_1", updatedYaml);
    expect(third).toEqual({ changed: true });
    expect(await readFile(filePath, "utf8")).toBe(updatedYaml);
    expect(await readdir(path.join(root, "dynamic"))).toEqual(["edge_edge_site_1.yml"]);

    expect(await manager.removeEdgeMultiUpstreamRoutes("edge_site_1")).toBe(true);
    await expect(lstat(filePath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await manager.removeEdgeMultiUpstreamRoutes("edge_site_1")).toBe(false);
  });

  it("rejects path traversal routeKey and invalid YAML without writing files", async () => {
    const root = await makeTempIngressRoot();
    const manager = new TraefikIngressFileManager(root);
    const yaml = buildEdgeMultiUpstreamTraefikYaml(makeBaseInput());

    await expect(manager.writeEdgeMultiUpstreamRoutes("../pwn", yaml)).rejects.toMatchObject({
      code: "HOST_POLICY_DENIED",
    });
    await expect(manager.removeEdgeMultiUpstreamRoutes("../pwn")).rejects.toMatchObject({
      code: "HOST_POLICY_DENIED",
    });
    await expect(manager.writeEdgeMultiUpstreamRoutes("site_1", "")).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });
    await expect(manager.writeEdgeMultiUpstreamRoutes("site_1", "http:\0bad")).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });
    expect(await readdir(path.join(root, "dynamic")).catch(() => [])).toEqual([]);
  });

  it("refuses to overwrite or read through a symlink at the edge route target", async () => {
    const root = await makeTempIngressRoot();
    const manager = new TraefikIngressFileManager(root);
    const dynamicDir = path.join(root, "dynamic");
    await mkdir(dynamicDir, { recursive: true });
    const outside = path.join(path.dirname(root), "secret.txt");
    await writeFile(outside, "keep");
    await symlink(outside, path.join(dynamicDir, "edge_site_1.yml"));

    const yaml = buildEdgeMultiUpstreamTraefikYaml(makeBaseInput({ routeKey: "site_1" }));
    await expect(manager.writeEdgeMultiUpstreamRoutes("site_1", yaml)).rejects.toMatchObject({
      code: "HOST_POLICY_DENIED",
    });
    expect(await readFile(outside, "utf8")).toBe("keep");
  });

  it("serializes edge route writes with manual certificate manifest writes via inSiteFileLine", async () => {
    const root = await makeTempIngressRoot();
    const manager = new TraefikIngressFileManager(root);
    const yamlA = buildEdgeMultiUpstreamTraefikYaml(makeBaseInput({ routeKey: "site_a" }));
    const yamlB = buildEdgeMultiUpstreamTraefikYaml(makeBaseInput({ routeKey: "site_b" }));

    const results = await Promise.all([
      manager.writeEdgeMultiUpstreamRoutes("site_a", yamlA),
      manager.writeManualCertificateManifest("tls:\n  certificates: []\n"),
      manager.writeEdgeMultiUpstreamRoutes("site_b", yamlB),
    ]);

    expect(results.slice(0, 1)).toEqual([{ changed: true }]);
    expect(results.slice(2)).toEqual([{ changed: true }]);
    expect((await readdir(path.join(root, "dynamic"))).sort()).toEqual([
      "edge_site_a.yml",
      "edge_site_b.yml",
      "hp-manual-certificates.yml",
    ]);
  });
});
