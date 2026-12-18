import { describe, expect, it } from "vitest";
import type { NodeRole } from "@hosting-panel/contracts";
import { makeClientAdminError } from "@/components/admin/admin-api-error-alert";
import { en } from "@/i18n/en";
import { it as itMessages } from "@/i18n/it";
import { formatAdminErrorText, hasFieldError, resolveAdminApiError } from "@/lib/admin-api-error";
import { CSRF_STALE_CODE, CSRF_STALE_REASON } from "@/lib/csrf-stale";
import {
  effectiveHostStatusView,
  networkExposureLabel,
  networkExposureView,
} from "@/lib/host-status";
import { buildEnrollCommand } from "@/lib/node-enroll-command";

describe("resolveAdminApiError, formatAdminErrorText & hasFieldError", () => {
  it("maps stale CSRF refusal to csrfStale with localized reload guidance and clears fieldErrors", () => {
    const resolved = resolveAdminApiError(en, {
      error: {
        code: "PERMISSION_DENIED",
        message: "Token CSRF non valido o non corrispondente",
        details: [
          {
            field: "X-CSRF-Token",
            reason: CSRF_STALE_REASON,
            message: "Token CSRF non valido o non corrispondente",
          },
        ],
      },
    });

    expect(resolved).toEqual({
      message: en.errors.csrfStale,
      detail: null,
      code: CSRF_STALE_CODE,
      reason: CSRF_STALE_REASON,
      field: null,
      fieldErrors: {},
    });
    expect(formatAdminErrorText(resolved)).toBe(en.errors.csrfStale);
  });

  it("uses localized reason messages and attaches distinct concrete API context as detail", () => {
    const reasonMessages = {
      cluster_has_nodes: "This cluster cannot be deleted while nodes are still assigned to it.",
    };
    const resolved = resolveAdminApiError(
      en,
      {
        error: {
          code: "RESOURCE_LOCKED",
          message: "Cluster 'eu-west' cannot be deleted while 3 node(s) are assigned.",
          details: [
            {
              field: "clusterId",
              reason: "cluster_has_nodes",
              message: "Cluster 'eu-west' cannot be deleted while 3 node(s) are assigned.",
            },
          ],
        },
      },
      reasonMessages,
    );

    expect(resolved).toEqual({
      message: "This cluster cannot be deleted while nodes are still assigned to it.",
      detail: "Cluster 'eu-west' cannot be deleted while 3 node(s) are assigned.",
      code: "RESOURCE_LOCKED",
      reason: "cluster_has_nodes",
      field: "clusterId",
      fieldErrors: {
        clusterId: "This cluster cannot be deleted while nodes are still assigned to it.",
      },
    });
    expect(formatAdminErrorText(resolved)).toBe(
      "This cluster cannot be deleted while nodes are still assigned to it. (Cluster 'eu-west' cannot be deleted while 3 node(s) are assigned.)",
    );
  });

  it("reads m.admin.hosts.errors directly and lets reasonMessages override it", () => {
    const fromCatalog = resolveAdminApiError(en, {
      error: {
        code: "VALIDATION_ERROR",
        message: "Request validation failed.",
        details: [
          {
            field: "nodeRoles",
            reason: "nat_node_cannot_be_public_edge",
            message: en.admin.hosts.errors.nat_node_cannot_be_public_edge,
          },
        ],
      },
    });

    expect(fromCatalog.message).toBe(en.admin.hosts.errors.nat_node_cannot_be_public_edge);
    // Identical API message is not duplicated into detail.
    expect(fromCatalog.detail).toBeNull();
    expect(fromCatalog.field).toBe("nodeRoles");
    expect(fromCatalog.fieldErrors).toEqual({
      nodeRoles: en.admin.hosts.errors.nat_node_cannot_be_public_edge,
    });
    expect(formatAdminErrorText(fromCatalog)).toBe(en.admin.hosts.errors.nat_node_cannot_be_public_edge);

    const overridden = resolveAdminApiError(
      en,
      {
        error: {
          code: "HOST_POLICY_DENIED",
          message: "Request validation failed.",
          details: [{ field: "hostId", reason: "host_is_control_plane" }],
        },
      },
      { host_is_control_plane: "Custom override copy." },
    );
    expect(overridden.message).toBe("Custom override copy.");
    expect(overridden.detail).toBeNull();
  });

  it("prefers the earliest mapped domain reason over an earlier unmapped Zod issue code", () => {
    const resolved = resolveAdminApiError(en, {
      error: {
        code: "VALIDATION_ERROR",
        message: "Request validation failed.",
        details: [
          {
            field: "name",
            reason: "too_small",
            message: "String must contain at least 1 character(s)",
          },
          {
            field: "wireguardEndpoint",
            reason: "wireguard_endpoint_invalid",
            message: "Endpoint 'bad' is missing a UDP port.",
          },
        ],
      },
    });

    expect(resolved.reason).toBe("wireguard_endpoint_invalid");
    expect(resolved.field).toBe("wireguardEndpoint");
    expect(resolved.message).toBe(en.admin.hosts.errors.wireguard_endpoint_invalid);
    expect(resolved.detail).toBe("Endpoint 'bad' is missing a UDP port.");
    expect(resolved.fieldErrors).toEqual({
      name: "String must contain at least 1 character(s)",
      wireguardEndpoint: en.admin.hosts.errors.wireguard_endpoint_invalid,
    });
  });

  it("resolves existing ssh_* reasons from m.errors", () => {
    const resolved = resolveAdminApiError(en, {
      error: {
        code: "HOST_JOB_FAILED",
        message: "SSH authentication failed on 203.0.113.10:22",
        details: [{ field: "ssh.username", reason: "ssh_auth_failed" }],
      },
    });

    expect(resolved.message).toBe(en.errors.ssh_auth_failed);
    expect(resolved.detail).toBe("SSH authentication failed on 203.0.113.10:22");
    expect(resolved.fieldErrors).toEqual({ "ssh.username": en.errors.ssh_auth_failed });
  });

  it("extracts multiple fieldErrors, preserves descriptive detail messages, and skips prototype keys", () => {
    const resolved = resolveAdminApiError(
      en,
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Request validation failed.",
          details: [
            {
              field: "wireguardCidr",
              reason: "invalid_wireguard_cidr",
              message: "CIDR 10.200.0.1/24 must use a network address.",
            },
            {
              field: "wireguardListenPort",
              reason: "too_big",
              message: "Port must be between 1024 and 65535.",
            },
            {
              field: "ignoredGeneric",
              message: "Validation failed.",
            },
            {
              field: "__proto__",
              message: "Should be ignored",
            },
          ],
        },
      },
      { invalid_wireguard_cidr: "Enter a valid IPv4 CIDR network address." },
    );

    expect(resolved.message).toBe("Enter a valid IPv4 CIDR network address.");
    expect(resolved.detail).toBe("CIDR 10.200.0.1/24 must use a network address.");
    expect(resolved.fieldErrors).toEqual({
      wireguardCidr: "Enter a valid IPv4 CIDR network address.",
      wireguardListenPort: "Port must be between 1024 and 65535.",
    });
    expect(Object.hasOwn(resolved.fieldErrors, "__proto__")).toBe(false);
    expect(Object.hasOwn(resolved.fieldErrors, "ignoredGeneric")).toBe(false);
  });

  it("preserves non-generic details[0].message when reason is unmapped", () => {
    const resolved = resolveAdminApiError(en, {
      error: {
        code: "VALIDATION_ERROR",
        message: "Dati della richiesta non validi",
        details: [
          {
            field: "publicIpv4",
            reason: "custom",
            message: "Public IPv4 address is required for nat-port-forwarded exposure.",
          },
        ],
      },
    });

    expect(resolved.message).toBe("Public IPv4 address is required for nat-port-forwarded exposure.");
    expect(resolved.detail).toBeNull();
    expect(resolved.field).toBe("publicIpv4");
    expect(resolved.fieldErrors).toEqual({
      publicIpv4: "Public IPv4 address is required for nat-port-forwarded exposure.",
    });
  });

  it("preserves non-generic top-level API message for descriptive domain error codes", () => {
    for (const code of [
      "VALIDATION_ERROR",
      "RESOURCE_LOCKED",
      "HOST_POLICY_DENIED",
      "HOST_JOB_FAILED",
      "ALREADY_EXISTS",
      "NOT_FOUND",
      "QUOTA_EXCEEDED",
      "NODE_TUNNEL_OFFLINE",
    ]) {
      const concrete = `Specific explanation for ${code}: 2 active sites remain on host-mi-01.`;
      const resolved = resolveAdminApiError(en, {
        error: {
          code,
          message: concrete,
          details: [],
        },
      });
      expect(resolved.message, code).toBe(concrete);
      expect(resolved.detail, code).toBeNull();
      expect(resolved.code, code).toBe(code);
    }
  });

  it("never leaks raw details or top-level messages for unlisted codes or missing code", () => {
    const rateLimited = resolveAdminApiError(en, {
      error: {
        code: "RATE_LIMITED",
        message: "Bucket rl:10.0.0.5 exceeded",
        details: [{ field: "ip", message: "Internal bucket key rl:10.0.0.5" }],
      },
    });
    expect(rateLimited.message).toBe(en.errors.RATE_LIMITED);
    expect(rateLimited.detail).toBeNull();
    expect(rateLimited.fieldErrors).toEqual({});

    const invalidCreds = resolveAdminApiError(en, {
      error: {
        code: "INVALID_CREDENTIALS",
        message: "No matching row in users table",
        details: [{ field: "email", message: "User row does not exist" }],
      },
    });
    expect(invalidCreds.message).toBe(en.errors.INVALID_CREDENTIALS);
    expect(invalidCreds.detail).toBeNull();
    expect(invalidCreds.fieldErrors).toEqual({});

    const noCode = resolveAdminApiError(en, {
      error: {
        message: "Raw backend error without code",
        details: [{ field: "db", message: "FATAL: connection refused" }],
      },
    });
    expect(noCode.message).toBe(en.errors.generic);
    expect(noCode.detail).toBeNull();
    expect(noCode.code).toBeNull();
    expect(noCode.fieldErrors).toEqual({});
  });

  it("falls back to localized errorMessage(m, code) for generic API messages and never exposes INTERNAL_ERROR internals", () => {
    for (const genericMsg of [
      "Request validation failed.",
      "Invalid request.",
      "Validation failed.",
      "An unexpected internal error occurred.",
      "Dati della richiesta non validi",
    ]) {
      const resolved = resolveAdminApiError(en, {
        error: { code: "VALIDATION_ERROR", message: genericMsg, details: [] },
      });
      expect(resolved.message, genericMsg).toBe(en.errors.VALIDATION_ERROR);
      expect(resolved.detail, genericMsg).toBeNull();
    }

    const internal = resolveAdminApiError(itMessages, {
      error: {
        code: "INTERNAL_ERROR",
        message: "ECONNREFUSED 127.0.0.1:5432",
        details: [{ field: "db", message: "password authentication failed for user postgres" }],
      },
    });
    expect(internal.message).toBe(itMessages.errors.INTERNAL_ERROR);
    expect(internal.detail).toBeNull();
    expect(internal.fieldErrors).toEqual({});
  });

  it("redacts sensitive bearer tokens and PEM blocks if present in API detail text and handles malformed payloads", () => {
    const redacted = resolveAdminApiError(en, {
      error: {
        code: "VALIDATION_ERROR",
        message: "Authorization Bearer super.secret.token failed",
        details: [],
      },
    });
    expect(redacted.message).toBe("Authorization Bearer [REDACTED] failed");

    for (const bad of [null, undefined, "oops", 42, {}, { error: null }]) {
      const resolved = resolveAdminApiError(en, bad);
      expect(resolved).toEqual({
        message: en.errors.generic,
        detail: null,
        code: null,
        reason: null,
        field: null,
        fieldErrors: {},
      });
    }
  });

  it("hasFieldError and makeClientAdminError inspect and build field errors safely", () => {
    expect(hasFieldError(null, "name")).toBe(false);

    const single = makeClientAdminError("Enter a valid CIDR.", "wireguardCidr");
    expect(single).toEqual({
      message: "Enter a valid CIDR.",
      detail: null,
      code: null,
      reason: null,
      field: "wireguardCidr",
      fieldErrors: { wireguardCidr: "Enter a valid CIDR." },
    });
    expect(hasFieldError(single, "wireguardCidr")).toBe(true);
    expect(hasFieldError(single, "name", "wireguardCidr")).toBe(true);
    expect(hasFieldError(single, "name")).toBe(false);
    expect(hasFieldError(single, "toString")).toBe(false);

    const multi = makeClientAdminError("Fix highlighted fields.", {
      name: "Name is required.",
      slug: "Slug is required.",
    });
    expect(multi.field).toBe("name");
    expect(hasFieldError(multi, "slug")).toBe(true);
    expect(hasFieldError(multi, "region")).toBe(false);

    const plain = makeClientAdminError("Something failed.");
    expect(plain.field).toBeNull();
    expect(plain.fieldErrors).toEqual({});
  });

  it("resolves all multi-node site placement domain reason codes in EN and IT", () => {
    const placementCases = [
      ["NOT_FOUND", "hostId", "host_not_found"],
      ["NOT_FOUND", "nodePoolId", "node_pool_not_found"],
      ["VALIDATION_ERROR", "hostId", "host_not_worker"],
      ["RESOURCE_LOCKED", "hostId", "host_not_ready"],
      ["RESOURCE_LOCKED", "hostId", "host_not_enrolled"],
      ["HOST_POLICY_DENIED", "hostId", "host_revoked"],
      ["RESOURCE_LOCKED", "nodePoolId", "pool_not_active"],
      ["RESOURCE_LOCKED", "nodePoolId", "pool_no_eligible_hosts"],
      ["VALIDATION_ERROR", "hostId", "placement_conflict"],
      ["HOST_POLICY_DENIED", "hostId", "placement_not_allowed"],
      ["NODE_TUNNEL_OFFLINE", "hostId", "node_tunnel_offline"],
      ["DEDICATED_HOST_OCCUPIED", "hostId", "dedicated_host_occupied"],
      ["SHARED_MODE_GATED", "hostId", "shared_mode_gated"],
    ] as const;

    for (const [code, field, reason] of placementCases) {
      const enResolved = resolveAdminApiError(en, {
        error: {
          code,
          message: "Request validation failed.",
          details: [{ field, reason }],
        },
      });
      const itResolved = resolveAdminApiError(itMessages, {
        error: {
          code,
          message: "Dati della richiesta non validi",
          details: [{ field, reason }],
        },
      });

      expect(enResolved.message, `en:${reason}`).toBe(en.admin.hosts.errors[reason]);
      expect(itResolved.message, `it:${reason}`).toBe(itMessages.admin.hosts.errors[reason]);
      expect(enResolved.message, `en!=it:${reason}`).not.toBe(itResolved.message);
      expect(enResolved.fieldErrors[field], `en field:${reason}`).toBe(en.admin.hosts.errors[reason]);
      expect(itResolved.fieldErrors[field], `it field:${reason}`).toBe(itMessages.admin.hosts.errors[reason]);
      expect(hasFieldError(enResolved, field), `hasFieldError en:${reason}`).toBe(true);
      expect(hasFieldError(itResolved, field), `hasFieldError it:${reason}`).toBe(true);
    }
  });

  it("resolves cross-host restore, local backup target, and cross-host link domain reasons in EN and IT", () => {
    const crossHostCases = [
      ["VALIDATION_ERROR", "targetHostId", "cross_host_requires_s3"],
      ["VALIDATION_ERROR", "hostId", "local_target_host_mismatch"],
      ["NOT_SUPPORTED", "targetStackId", "cross_host_link_not_supported"],
    ] as const;

    for (const [code, field, reason] of crossHostCases) {
      const enResolved = resolveAdminApiError(en, {
        error: {
          code,
          message: "Request validation failed.",
          details: [{ field, reason }],
        },
      });
      const itResolved = resolveAdminApiError(itMessages, {
        error: {
          code,
          message: "Dati della richiesta non validi",
          details: [{ field, reason }],
        },
      });

      expect(enResolved.message, `en:${reason}`).toBe(en.admin.hosts.errors[reason]);
      expect(itResolved.message, `it:${reason}`).toBe(itMessages.admin.hosts.errors[reason]);
      expect(enResolved.message, `en!=it:${reason}`).not.toBe(itResolved.message);
      expect(enResolved.detail, `en detail:${reason}`).toBeNull();
      expect(itResolved.detail, `it detail:${reason}`).toBeNull();
      expect(enResolved.reason, `en reason:${reason}`).toBe(reason);
      expect(itResolved.reason, `it reason:${reason}`).toBe(reason);
      expect(enResolved.fieldErrors[field], `en field:${reason}`).toBe(en.admin.hosts.errors[reason]);
      expect(itResolved.fieldErrors[field], `it field:${reason}`).toBe(itMessages.admin.hosts.errors[reason]);
      expect(hasFieldError(enResolved, field), `hasFieldError en:${reason}`).toBe(true);
      expect(hasFieldError(itResolved, field), `hasFieldError it:${reason}`).toBe(true);
    }
  });
});

describe("effectiveHostStatusView, networkExposureLabel & networkExposureView", () => {
  const words = {
    statuses: en.admin.hosts.statuses,
    modes: en.admin.hosts.modes,
    unknown: en.admin.hosts.unknown,
    tunnel: en.admin.hosts.tunnel,
  };

  it("downgrades a ready remote-outbound host with a disconnected tunnel to warn/disconnected", () => {
    expect(
      effectiveHostStatusView(words, {
        status: "ready",
        transportMode: "remote-outbound",
        tunnelConnected: false,
      }),
    ).toEqual({ tone: "warn", label: en.admin.hosts.tunnel.disconnected });
  });

  it("preserves normal hostStatusView when tunnel is connected, local-uds, or host is not ready", () => {
    expect(
      effectiveHostStatusView(words, {
        status: "ready",
        transportMode: "remote-outbound",
        tunnelConnected: true,
      }),
    ).toEqual({ tone: "ok", label: en.admin.hosts.statuses.ready });

    expect(
      effectiveHostStatusView(words, {
        status: "ready",
        transportMode: "local-uds",
        tunnelConnected: false,
      }),
    ).toEqual({ tone: "ok", label: en.admin.hosts.statuses.ready });

    expect(
      effectiveHostStatusView(words, {
        status: "offline",
        transportMode: "remote-outbound",
        tunnelConnected: false,
      }),
    ).toEqual({ tone: "down", label: en.admin.hosts.statuses.offline });

    expect(
      effectiveHostStatusView(words, {
        status: "maintenance",
        transportMode: "remote-outbound",
        tunnelConnected: false,
      }),
    ).toEqual({ tone: "warn", label: en.admin.hosts.statuses.maintenance });

    expect(effectiveHostStatusView(words, { status: "future_state" })).toEqual({
      tone: "idle",
      label: en.admin.hosts.unknown,
    });
  });

  it("resolves network exposure labels without warning tone for valid NAT modes and falls back safely", () => {
    const exposureWords = {
      exposures: {
        "public-direct": "Public direct",
        "nat-outbound": "NAT outbound only",
        "nat-port-forwarded": "NAT port-forwarded",
      },
      unknown: "Unknown",
    };

    expect(networkExposureLabel(exposureWords, "public-direct")).toBe("Public direct");
    expect(networkExposureLabel(exposureWords, "nat-outbound")).toBe("NAT outbound only");
    expect(networkExposureLabel(exposureWords, "nat-port-forwarded")).toBe("NAT port-forwarded");
    expect(networkExposureLabel(exposureWords, undefined)).toBe("Unknown");
    expect(networkExposureLabel(exposureWords, null)).toBe("Unknown");
    expect(networkExposureLabel(exposureWords, "unrecognized")).toBe("Unknown");
    expect(networkExposureLabel(exposureWords, "toString")).toBe("Unknown");

    expect(networkExposureView(exposureWords, "public-direct")).toEqual({
      tone: "ok",
      label: "Public direct",
    });
    expect(networkExposureView(exposureWords, "nat-outbound")).toEqual({
      tone: "idle",
      label: "NAT outbound only",
    });
    expect(networkExposureView(exposureWords, "nat-port-forwarded")).toEqual({
      tone: "idle",
      label: "NAT port-forwarded",
    });
    expect(networkExposureView(exposureWords, undefined)).toEqual({
      tone: "idle",
      label: "Unknown",
    });
    expect(networkExposureView(exposureWords, "unrecognized")).toEqual({
      tone: "idle",
      label: "Unknown",
    });
    expect(networkExposureView(exposureWords, "toString")).toEqual({
      tone: "idle",
      label: "Unknown",
    });
  });
});

describe("buildEnrollCommand NAT, WireGuard port, and shell safety hardening", () => {
  const TOKEN = "enr_tok_0123456789abcdef";

  it("appends --network-exposure, trimmed public --public-ipv4, and custom --wg-port", () => {
    const cmd = buildEnrollCommand("https://panel.example.test/", TOKEN, {
      roles: ["worker", "edge"],
      networkExposure: "nat-port-forwarded",
      publicIpv4: " 203.0.113.10 ",
      wireguardListenPort: 51845,
    });

    expect(cmd).toBe(
      `curl -fsSL https://panel.example.test/v1/nodes/bootstrap-script | ` +
        `sudo bash -s -- --control-plane-url https://panel.example.test --token ${TOKEN} ` +
        `--roles worker,edge --network-exposure nat-port-forwarded --public-ipv4 203.0.113.10 --wg-port 51845`,
    );
  });

  it("omits --wg-port for default 51820 or invalid port numbers, and strictly enforces isPublicRoutableIpv4", () => {
    for (const port of [51820, 1023, 0, -5, 65536, 51821.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const cmd = buildEnrollCommand("https://panel.example.test", TOKEN, {
        networkExposure: "nat-outbound",
        publicIpv4: "   ",
        wireguardListenPort: port,
      });
      expect(cmd, `port=${String(port)}`).toContain("--network-exposure nat-outbound");
      expect(cmd, `port=${String(port)}`).not.toContain("--wg-port");
      expect(cmd, `port=${String(port)}`).not.toContain("--public-ipv4");
    }

    for (const rejectedIp of [
      "--skip-firewall",
      "-x",
      "192.168.1.50",
      "10.0.0.1",
      "100.64.0.1",
      "127.0.0.1",
      "203.0.113.10/32",
      "203.0.113.10; rm -rf /",
      "$(whoami)",
      "not-an-ip",
    ]) {
      const cmd = buildEnrollCommand("https://panel.example.test", TOKEN, {
        publicIpv4: rejectedIp,
        wireguardListenPort: 1024,
      });
      expect(cmd, `publicIpv4=${rejectedIp}`).not.toContain("--public-ipv4");
      expect(cmd, `publicIpv4=${rejectedIp}`).not.toContain(rejectedIp);
      expect(cmd, `publicIpv4=${rejectedIp}`).toContain("--wg-port 1024");
    }

    const maxPortCmd = buildEnrollCommand("https://panel.example.test", TOKEN, {
      publicIpv4: "203.0.113.10",
      wireguardListenPort: 65535,
    });
    expect(maxPortCmd).toContain("--public-ipv4 203.0.113.10");
    expect(maxPortCmd).toContain("--wg-port 65535");
  });

  it("rejects unsafe controlPlaneUrl, token, or TLS fingerprint, and filters roles against the closed allowlist", () => {
    for (const badUrl of [
      "",
      "javascript:alert(1)",
      "ftp://panel.example.test",
      "https://panel.example.test; rm -rf /",
      "https://panel.example.test/subpath",
      "https://panel.example.test?a=1",
      "https://user:pass@panel.example.test",
      "https://panel.example.test $(id)",
    ]) {
      expect(() => buildEnrollCommand(badUrl, TOKEN), `url=${badUrl}`).toThrow();
    }

    for (const badToken of ["", "--evil-flag", "tok; rm -rf /", "tok $(id)", "tok with space"]) {
      expect(() => buildEnrollCommand("https://panel.example.test", badToken), `token=${badToken}`).toThrow();
    }

    const filteredRolesCmd = buildEnrollCommand("https://panel.example.test", TOKEN, {
      roles: ["worker", "evil;rm -rf /" as NodeRole, "edge", "worker"],
    });
    expect(filteredRolesCmd).toContain("--roles worker,edge");
    expect(filteredRolesCmd).not.toContain("evil");

    expect(() =>
      buildEnrollCommand("https://panel.example.test", TOKEN, {
        bootstrapInfo: {
          controlPlaneUrl: "https://panel.example.test",
          releaseVersion: "0.25.0",
          tlsPinRequired: true,
          tlsCaFingerprintSha256: "not-hex; rm -rf /",
          tlsCaCertPem: "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n",
          bootstrapScriptPath: "/v1/nodes/bootstrap-script",
          wireguardUdpPort: 51820,
        },
      }),
    ).toThrow();
  });

  it("preserves NAT and WireGuard port flags in TLS-pinned bootstrap commands", () => {
    const fakeSha = "b".repeat(64);
    const cmd = buildEnrollCommand("https://panel.example.test", TOKEN, {
      roles: ["worker"],
      networkExposure: "nat-port-forwarded",
      publicIpv4: "203.0.113.42",
      wireguardListenPort: 51900,
      bootstrapInfo: {
        controlPlaneUrl: "https://panel.example.test",
        releaseVersion: "0.25.0",
        tlsPinRequired: true,
        tlsCaFingerprintSha256: fakeSha,
        tlsCaCertPem: "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n",
        bootstrapScriptPath: "/v1/nodes/bootstrap-script",
        wireguardUdpPort: 51900,
      },
    });

    expect(cmd).toContain("--roles worker");
    expect(cmd).toContain("--version 0.25.0");
    expect(cmd).toContain("--network-exposure nat-port-forwarded");
    expect(cmd).toContain("--public-ipv4 203.0.113.42");
    expect(cmd).toContain("--wg-port 51900");
    expect(cmd).toContain(`--ca-sha256 ${fakeSha}`);
  });
});
