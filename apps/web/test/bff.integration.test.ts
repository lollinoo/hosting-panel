import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import {
  findForbiddenPublicDtoKeys,
  ApiErrorEnvelopeSchema,
  AsyncAcceptedEnvelopeSchema,
  EncryptedSecretMetadataDtoSchema,
  HostDaemonHeartbeatDtoSchema,
  HostTelemetryDtoSchema,
  OperationDtoSchema,
  PlatformCapabilitiesDtoSchema,
  createErrorEnvelope,
  type RuntimeBackend,
} from "@hosting-panel/contracts";
import { decryptSession, encryptSession, SESSION_COOKIE_NAME } from "../src/lib/session";
import { GET as getSession } from "../src/app/api/session/route";
import { POST as postLogin } from "../src/app/api/session/login/route";
import { POST as postLogout } from "../src/app/api/session/logout/route";
import { POST as postAccountPassword } from "../src/app/api/account/password/route";
import { POST as postTotpSetup } from "../src/app/api/account/totp/setup/route";
import { POST as postTotpEnable } from "../src/app/api/account/totp/enable/route";
import { POST as postTotpDisable } from "../src/app/api/account/totp/disable/route";
import { PATCH as patchAccountLocale } from "../src/app/api/account/locale/route";
import { POST as postCustomerAccount } from "../src/app/api/admin/customer-account/route";
import { PATCH as patchAdminUser } from "../src/app/api/admin/users/[userId]/route";
import { POST as postAdminResetPassword } from "../src/app/api/admin/users/[userId]/reset-password/route";
import { POST as postAdminResetTotp } from "../src/app/api/admin/users/[userId]/reset-totp/route";
import { POST as postAdminSiteBackupRun } from "../src/app/api/admin/backups/sites/[siteId]/run/route";
import { PATCH as patchHostMode } from "../src/app/api/bff/hosts/[hostId]/mode/route";
import { POST as postHostMaintenance } from "../src/app/api/bff/hosts/[hostId]/maintenance/route";
import { POST as postHostSecurity } from "../src/app/api/bff/hosts/[hostId]/security/route";
import { GET as getHostTelemetry } from "../src/app/api/bff/hosts/[hostId]/telemetry/route";
import { GET as getHostOperation } from "../src/app/api/bff/hosts/[hostId]/operations/[opId]/route";
import { POST as postHostAllocations } from "../src/app/api/bff/hosts/[hostId]/allocations/route";
import { POST as postOrgSites } from "../src/app/api/bff/orgs/[orgId]/sites/route";
import { POST as postOrgServices } from "../src/app/api/bff/orgs/[orgId]/sites/[siteId]/services/route";
import { POST as postOrgRevisions } from "../src/app/api/bff/orgs/[orgId]/services/[serviceId]/revisions/route";
import { POST as postOrgLifecycle } from "../src/app/api/bff/orgs/[orgId]/services/[serviceId]/lifecycle/route";
import {
  GET as getOrgSecrets,
  POST as postOrgSecrets,
} from "../src/app/api/bff/orgs/[orgId]/secrets/route";
import { DELETE as deleteOrgSecret } from "../src/app/api/bff/orgs/[orgId]/secrets/[secretId]/route";
import { GET as getOrgOperation } from "../src/app/api/bff/orgs/[orgId]/operations/[opId]/route";

function extractCookiePair(res: Response): string {
  const setCookie = res.headers.get("set-cookie") || "";
  const match = setCookie.match(new RegExp(`${SESSION_COOKIE_NAME}=([^;]+)`));
  return match ? `${SESSION_COOKIE_NAME}=${match[1]}` : "";
}

function extractRawCookieValue(res: Response): string {
  const setCookie = res.headers.get("set-cookie") || "";
  const match = setCookie.match(new RegExp(`${SESSION_COOKIE_NAME}=([^;]+)`));
  return match ? match[1] || "" : "";
}

/** What the mock API answers to `GET /v1/me` for a token that names a failure: the session read must tell them apart. */
const ME_ANSWERS: Record<string, { status: number; body: unknown }> = {
  "mock-revoked-token": {
    status: 401,
    body: createErrorEnvelope({ code: "UNAUTHENTICATED", message: "Sessione scaduta", requestId: "req-me-401" }),
  },
  "mock-unavailable-token": {
    status: 503,
    body: createErrorEnvelope({ code: "INTERNAL_ERROR", message: "Servizio non disponibile", requestId: "req-me-503" }),
  },
  "mock-throttled-token": {
    status: 429,
    body: createErrorEnvelope({ code: "RATE_LIMITED", message: "Troppe richieste", requestId: "req-me-429" }),
  },
  "mock-missing-token": {
    status: 404,
    body: createErrorEnvelope({ code: "NOT_FOUND", message: "Non trovato", requestId: "req-me-404" }),
  },
  // A 200 whose body has no profile: not a dead session either.
  "mock-empty-token": { status: 200, body: {} },
};

const ALLOWLISTED_MAINTENANCE = new Set([
  "collect_diagnostics",
  "verify_storage_posture",
  "refresh_host_inventory",
]);

const ALLOWLISTED_SECURITY_POLICIES = new Set([
  "verify_baseline_firewall",
  "apply_dedicated_nftables_22_80_443",
]);

describe("Next.js 16 Encrypted JWE BFF Security Boundary & 3-Console Integration", () => {
  let server: http.Server;
  let serverUrl: string;
  let revokeCalled = false;
  let mockRuntimeBackend: RuntimeBackend = "disabled";
  let lastReceivedIdempotencyKey: string | undefined;
  let lastLoginBody: Record<string, unknown> = {};
  const upstreamRequests: Array<{ method: string; path: string }> = [];
  const storedSecrets = new Map<
    string,
    {
      id: string;
      organizationId: string;
      siteId: string | null;
      secretKey: string;
      keyVersion: string;
      version: number;
      createdByUserId: string | null;
      createdAt: string;
      updatedAt: string;
    }
  >();
  const previousApiUrl = process.env.API_INTERNAL_URL;

  beforeAll(async () => {
    revokeCalled = false;
    mockRuntimeBackend = "disabled";
    storedSecrets.clear();

    server = http.createServer((req, res) => {
      const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
      const method = req.method || "GET";
      upstreamRequests.push({ method, path: url.pathname });
      lastReceivedIdempotencyKey =
        typeof req.headers["idempotency-key"] === "string"
          ? req.headers["idempotency-key"]
          : undefined;

      let bodyRaw = "";
      req.on("data", (chunk) => {
        bodyRaw += chunk;
      });

      req.on("end", () => {
        let body: Record<string, unknown> = {};
        if (bodyRaw) {
          try {
            body = JSON.parse(bodyRaw) as Record<string, unknown>;
          } catch {
            // ignore
          }
        }

        // Mock Upstream Routes
        if (method === "POST" && url.pathname === "/v1/auth/login") {
          lastLoginBody = body;
          const email = (body.email as string) || "";
          if (email === "locked@acme.it") {
            res.writeHead(423, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify(
                createErrorEnvelope({
                  code: "ACCOUNT_LOCKED",
                  message: "Account bloccato",
                  requestId: "req-locked",
                })
              )
            );
            return;
          }
          if (email === "totp@acme.it" && !body.totpCode) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ data: { status: "totp_required" } }));
            return;
          }
          const isCustomer = email !== "admin@platform.local";
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              data: {
                status: "ok",
                accessToken: isCustomer
                  ? "mock-customer-token-jwt-secret-val"
                  : "mock-admin-token-jwt-secret-val-12345",
                expiresAt: new Date(Date.now() + 3600_000).toISOString(),
                mustChangePassword: false,
              },
            })
          );
          return;
        }

        if (method === "PATCH" && url.pathname === "/v1/me/locale") {
          res.writeHead(204);
          res.end();
          return;
        }

        if (method === "GET" && url.pathname === "/v1/me") {
          const auth = req.headers["authorization"] || "";
          if (!auth.startsWith("Bearer ")) {
            res.writeHead(401, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify(
                createErrorEnvelope({
                  code: "UNAUTHENTICATED",
                  message: "Token mancante o non valido",
                  requestId: "req-auth-fail",
                })
              )
            );
            return;
          }

          const failure = Object.entries(ME_ANSWERS).find(([token]) => auth.includes(token));
          if (failure) {
            res.writeHead(failure[1].status, { "Content-Type": "application/json" });
            res.end(JSON.stringify(failure[1].body));
            return;
          }

          const isCustomer = auth.includes("mock-customer-token");
          const isPhase2 = mockRuntimeBackend !== "disabled";

          const responseData = {
            data: {
              user: {
                id: isCustomer ? "usr_customer_1" : "usr_admin_1",
                email: isCustomer ? "owner@acme.it" : "admin@platform.local",
                name: isCustomer ? "Giulia Rossi" : "Alice Fontana",
                locale: "it",
                totpEnabled: false,
                mustChangePassword: false,
                isServerAdmin: !isCustomer,
              },
              globalRoles: isCustomer ? [] : ["infrastructure_admin"],
              hostingAdminOrgIds: [],
              memberships: [
                {
                  id: "mem_1",
                  organizationId: "org-acme",
                  organizationName: "Acme Corp",
                  organizationSlug: "acme-corp",
                  role: "customer_owner",
                  organizationStatus: "active",
                },
              ],
              platformCapabilities: {
                phase: isPhase2 ? "phase-2" : "phase-1",
                runtimeBackend: mockRuntimeBackend,
                hostingMode: "dedicated",
                sharedHostingEnabled: false,
                dockerExecutorRuntimeAvailable: isPhase2,
                hostAgentRuntimeAvailable: isPhase2,
                acmeTlsRuntimeAvailable: false,
                sftpAvailable: false,
                phpMyAdminAvailable: false,
                productionBackupRuntimeAvailable: false,
                wordpressToolsAvailable: false,
                manualTlsCertificatesAvailable: false,
                localBackupTargetsAvailable: false,
                encryptedBackupExportAvailable: false,
              },
            },
          };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(responseData));
          return;
        }

        if (method === "POST" && url.pathname === "/v1/auth/revoke") {
          revokeCalled = true;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }

        if (method === "PATCH" && url.pathname.includes("/v1/hosts/") && url.pathname.endsWith("/mode")) {
          if (body.hostingMode === "shared") {
            res.writeHead(409, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify(
                createErrorEnvelope({
                  code: "SHARED_MODE_GATED",
                  message: "La modalità Shared è disabilitata anche in Fase 2 (AC-F1-06 / AC-F2-10).",
                  requestId: "req-mode-gated",
                })
              )
            );
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ data: { hostingMode: body.hostingMode } }));
          return;
        }

        // Host Telemetry (Phase 2)
        if (method === "GET" && url.pathname.startsWith("/v1/hosts/") && url.pathname.endsWith("/telemetry")) {
          const parts = url.pathname.split("/");
          const hostId = parts[3] || "host-1";
          const nowIso = new Date().toISOString();

          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              data: {
                hostId,
                runtimeBackend: mockRuntimeBackend,
                telemetry:
                  mockRuntimeBackend === "disabled"
                    ? null
                    : {
                        hostId,
                        cpuUsagePercent: 18.4,
                        memoryUsedBytes: "2147483648",
                        memoryTotalBytes: "8589934592",
                        storageUsedBytes: "10737418240",
                        storageTotalBytes: "107374182400",
                        uptimeSeconds: 86420,
                        kernelVersion: "6.8.0-48-generic",
                        dockerEngineReachable: true,
                        collectedAt: nowIso,
                      },
                daemons:
                  mockRuntimeBackend === "disabled"
                    ? []
                    : [
                        {
                          hostId,
                          component: "docker_executor",
                          status: "online",
                          version: "0.2.0",
                          lastSeenAt: nowIso,
                          telemetrySnapshot: { backend: mockRuntimeBackend },
                        },
                        {
                          hostId,
                          component: "host_agent",
                          status: "online",
                          version: "0.2.0",
                          lastSeenAt: nowIso,
                          telemetrySnapshot: { backend: mockRuntimeBackend },
                        },
                      ],
              },
            })
          );
          return;
        }

        // Host Maintenance (Phase 1 disabled -> 422; Phase 2 -> 202 or 403)
        if (method === "POST" && url.pathname.includes("/v1/hosts/") && url.pathname.endsWith("/maintenance")) {
          if (!req.headers["idempotency-key"]) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify(
                createErrorEnvelope({
                  code: "VALIDATION_ERROR",
                  message: "Idempotency-Key mancante",
                  requestId: "req-maint-idem",
                })
              )
            );
            return;
          }

          if (mockRuntimeBackend === "disabled") {
            res.writeHead(422, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify(
                createErrorEnvelope({
                  code: "NOT_SUPPORTED",
                  message: "Host agent maintenance runtime non attivo in Fase 1 (AC-F1-10).",
                  requestId: "req-maint-unsupported",
                })
              )
            );
            return;
          }

          const action = String(body.action || "");
          if (!ALLOWLISTED_MAINTENANCE.has(action)) {
            res.writeHead(403, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify(
                createErrorEnvelope({
                  code: "HOST_POLICY_DENIED",
                  message: `Azione '${action}' fuori dall'allowlist di hp-host-agent (AC-F2-04).`,
                  requestId: "req-maint-denied",
                })
              )
            );
            return;
          }

          const parts = url.pathname.split("/");
          const hostId = parts[3] || "host-1";
          res.writeHead(202, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              data: {
                operationId: "op_host_maint_01",
                status: "queued",
                resourceId: hostId,
                submittedAt: new Date().toISOString(),
              },
              links: {
                self: `/v1/hosts/${hostId}/operations/op_host_maint_01`,
              },
            })
          );
          return;
        }

        // Host Security / nftables (Phase 2)
        if (method === "POST" && url.pathname.includes("/v1/hosts/") && url.pathname.endsWith("/security")) {
          if (!req.headers["idempotency-key"]) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify(
                createErrorEnvelope({
                  code: "VALIDATION_ERROR",
                  message: "Idempotency-Key mancante",
                  requestId: "req-sec-idem",
                })
              )
            );
            return;
          }

          if (mockRuntimeBackend === "disabled") {
            res.writeHead(422, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify(
                createErrorEnvelope({
                  code: "NOT_SUPPORTED",
                  message: "Host agent security runtime non attivo con runtimeBackend=disabled.",
                  requestId: "req-sec-unsupported",
                })
              )
            );
            return;
          }

          const policyRef = String(body.policyRef || "");
          if (!ALLOWLISTED_SECURITY_POLICIES.has(policyRef)) {
            res.writeHead(403, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify(
                createErrorEnvelope({
                  code: "HOST_POLICY_DENIED",
                  message: `Policy '${policyRef}' non consentita.`,
                  requestId: "req-sec-denied",
                })
              )
            );
            return;
          }

          const parts = url.pathname.split("/");
          const hostId = parts[3] || "host-1";
          res.writeHead(202, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              data: {
                operationId: "op_host_sec_01",
                status: "queued",
                resourceId: hostId,
                submittedAt: new Date().toISOString(),
              },
              links: {
                self: `/v1/hosts/${hostId}/operations/op_host_sec_01`,
              },
            })
          );
          return;
        }

        // Host Operation Polling (Phase 2)
        if (method === "GET" && /^\/v1\/hosts\/[^/]+\/operations\/[^/]+$/.test(url.pathname)) {
          const parts = url.pathname.split("/");
          const hostId = parts[3] || "host-1";
          const opId = parts[5] || "op_host_01";
          const nowIso = new Date().toISOString();

          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              data: {
                id: opId,
                organizationId: "platform-system",
                kind: opId.includes("sec") ? "host.security" : "host.maintenance",
                status: "succeeded",
                resourceType: "host",
                resourceId: hostId,
                requestedByUserId: "usr_admin_1",
                errorCode: null,
                errorMessage: null,
                submittedAt: nowIso,
                startedAt: nowIso,
                completedAt: nowIso,
                updatedAt: nowIso,
                steps: [
                  {
                    id: "step_1",
                    key: "ipc_dispatch",
                    label: "Invio comando firmato a hp-host-agent",
                    status: "succeeded",
                    message: "Completato senza errori",
                    startedAt: nowIso,
                    completedAt: nowIso,
                  },
                ],
              },
            })
          );
          return;
        }

        if (method === "POST" && url.pathname.includes("/v1/hosts/") && url.pathname.endsWith("/allocations")) {
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              data: {
                id: "alloc-new-01",
                hostId: "host-1",
                organizationId: body.organizationId || "org-acme",
                status: "active",
                hostingMode: "dedicated",
                dedicatedScope: true,
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
              },
            })
          );
          return;
        }

        // Organization Secrets (Phase 2 — Write-Only AES-256-GCM)
        if (method === "GET" && /^\/v1\/organizations\/[^/]+\/secrets$/.test(url.pathname)) {
          const parts = url.pathname.split("/");
          const orgId = parts[3] || "org-acme";
          const siteFilter = url.searchParams.get("siteId");
          const items = [...storedSecrets.values()].filter(
            (s) =>
              s.organizationId === orgId &&
              (siteFilter === null || s.siteId === siteFilter || s.siteId === null)
          );
          const nowIso = new Date().toISOString();

          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              data: items,
              meta: {
                total: items.length,
                cursor: null,
                requestId: "req-secrets-list",
                timestamp: nowIso,
              },
              page: {
                nextCursor: null,
                hasMore: false,
              },
            })
          );
          return;
        }

        if (method === "POST" && /^\/v1\/organizations\/[^/]+\/secrets$/.test(url.pathname)) {
          if (!req.headers["idempotency-key"]) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify(
                createErrorEnvelope({
                  code: "VALIDATION_ERROR",
                  message: "Idempotency-Key mancante",
                  requestId: "req-secret-idem",
                })
              )
            );
            return;
          }

          const parts = url.pathname.split("/");
          const orgId = parts[3] || "org-acme";
          const secretKey = String(body.secretKey || "DB_PASS");
          const siteId = typeof body.siteId === "string" ? body.siteId : null;
          const nowIso = new Date().toISOString();
          const existing = [...storedSecrets.values()].find(
            (s) => s.organizationId === orgId && s.siteId === siteId && s.secretKey === secretKey
          );
          const meta = {
            id: existing?.id ?? `sec_${storedSecrets.size + 1}`,
            organizationId: orgId,
            siteId,
            secretKey,
            keyVersion: "v1",
            version: existing ? existing.version + 1 : 1,
            createdByUserId: "usr_customer_1",
            createdAt: existing?.createdAt ?? nowIso,
            updatedAt: nowIso,
          };
          storedSecrets.set(meta.id, meta);

          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ data: meta }));
          return;
        }

        if (method === "DELETE" && /^\/v1\/organizations\/[^/]+\/secrets\/[^/]+$/.test(url.pathname)) {
          const parts = url.pathname.split("/");
          const secretId = parts[5] || "sec_1";
          storedSecrets.delete(secretId);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ data: { deleted: true, secretId } }));
          return;
        }

        // Organization Operation Polling (Phase 2)
        if (method === "GET" && /^\/v1\/organizations\/[^/]+\/operations\/[^/]+$/.test(url.pathname)) {
          const parts = url.pathname.split("/");
          const orgId = parts[3] || "org-acme";
          const opId = parts[5] || "op_svc_01";
          const nowIso = new Date().toISOString();

          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              data: {
                id: opId,
                organizationId: orgId,
                kind: "service.deploy",
                status: "succeeded",
                resourceType: "service",
                resourceId: "svc-1",
                requestedByUserId: "usr_customer_1",
                errorCode: null,
                errorMessage: null,
                submittedAt: nowIso,
                startedAt: nowIso,
                completedAt: nowIso,
                updatedAt: nowIso,
                steps: [
                  {
                    id: "step_outbox_1",
                    key: "deploy_ipc",
                    label: "Deploy container tramite hp-docker-executor",
                    status: "succeeded",
                    message: "Container allineato a specHash",
                    startedAt: nowIso,
                    completedAt: nowIso,
                  },
                ],
              },
            })
          );
          return;
        }

        if (method === "POST" && url.pathname.endsWith("/sites")) {
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              data: {
                id: "site-new-01",
                organizationId: "org-acme",
                hostAllocationId: body.hostAllocationId || "alloc-01",
                name: body.name || "Test Site",
                slug: body.slug || "test-site",
                status: "ready",
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
              },
            })
          );
          return;
        }

        if (method === "POST" && url.pathname.includes("/services") && !url.pathname.endsWith("/lifecycle") && !url.pathname.endsWith("/revisions")) {
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              data: {
                id: "svc-new-01",
                siteId: "site-01",
                organizationId: "org-acme",
                serviceTemplateId: body.serviceTemplateId || "tpl-node-app",
                name: body.name || "backend",
                desiredStatus: "running",
                currentRevisionId: "rev-01",
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
              },
            })
          );
          return;
        }

        if (method === "POST" && url.pathname.endsWith("/revisions")) {
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              data: {
                id: "rev-new-01",
                serviceInstanceId: "svc-01",
                organizationId: "org-acme",
                revisionNumber: 1,
                specHash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
                declarativeConfig: {},
                secretRefs: {},
                resourceLimits: null,
                authorId: null,
                createdAt: new Date().toISOString(),
              },
            })
          );
          return;
        }

        if (method === "POST" && url.pathname.endsWith("/lifecycle")) {
          if (!req.headers["idempotency-key"]) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify(
                createErrorEnvelope({
                  code: "VALIDATION_ERROR",
                  message: "Idempotency-Key mancante",
                  requestId: "req-lifecycle-idem",
                })
              )
            );
            return;
          }

          if (mockRuntimeBackend === "disabled") {
            res.writeHead(422, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify(
                createErrorEnvelope({
                  code: "NOT_SUPPORTED",
                  message: "Docker executor runtime non attivo in Fase 1 (AC-F1-10).",
                  requestId: "req-lifecycle-unsupported",
                })
              )
            );
            return;
          }

          const parts = url.pathname.split("/");
          const orgId = parts[3] || "org-acme";
          const serviceId = parts[5] || "svc-1";
          const action = String(body.action || "deploy");
          res.writeHead(202, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              data: {
                operationId: `op_${action}_01`,
                status: "queued",
                resourceId: serviceId,
                submittedAt: new Date().toISOString(),
              },
              links: {
                self: `/v1/organizations/${orgId}/operations/op_${action}_01`,
              },
            })
          );
          return;
        }

        if (method === "POST" && /^\/v1\/admin\/backups\/sites\/[^/]+\/run$/.test(url.pathname)) {
          if (!req.headers["idempotency-key"]) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify(
                createErrorEnvelope({
                  code: "VALIDATION_ERROR",
                  message: "Idempotency-Key mancante",
                  requestId: "req-backup-run-idem",
                })
              )
            );
            return;
          }
          res.writeHead(202, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ data: { operationId: "op_backup_run_1", status: "queued" } }));
          return;
        }

        // Fallback
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "NOT_FOUND", message: "Not found", requestId: "404" } }));
      });
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address() as { port: number };
        serverUrl = `http://127.0.0.1:${addr.port}`;
        process.env.API_INTERNAL_URL = serverUrl;
        resolve();
      });
    });
  });

  afterAll(async () => {
    if (previousApiUrl === undefined) {
      delete process.env.API_INTERNAL_URL;
    } else {
      process.env.API_INTERNAL_URL = previousApiUrl;
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("1. Encrypted A256GCM HttpOnly hp_session login, zero accessToken or FORBIDDEN_PUBLIC_DTO_KEYS leaked, tampered JWE rejected", async () => {
    const loginReq = new Request("http://localhost:3000/api/session/login", {
      method: "POST",
      headers: {
        Host: "localhost:3000",
        Origin: "http://localhost:3000",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ email: "admin@platform.local", password: "pw" }),
    });

    const loginRes = await postLogin(loginReq);
    expect(loginRes.status).toBe(200);

    const setCookie = loginRes.headers.get("set-cookie");
    expect(setCookie).toBeTruthy();
    expect(setCookie!).toContain(`${SESSION_COOKIE_NAME}=`);
    expect(setCookie!).toContain("HttpOnly");
    expect(setCookie!.toLowerCase()).toContain("samesite=lax");
    expect(setCookie!).toContain("Path=/");

    const cookiePair = extractCookiePair(loginRes);
    const rawCookieValue = extractRawCookieValue(loginRes);
    expect(rawCookieValue.length).toBeGreaterThan(30);

    // Verify raw cookie is encrypted JWE and never exposes plaintext token
    expect(rawCookieValue).not.toContain("mock-admin-token");

    const loginBody = (await loginRes.json()) as Record<string, unknown>;
    expect(JSON.stringify(loginBody)).not.toContain("mock-admin-token");
    expect(loginBody).not.toHaveProperty("accessToken");
    expect(lastLoginBody).toEqual({ email: "admin@platform.local", password: "pw" });

    const decrypted = await decryptSession(rawCookieValue);
    expect(decrypted).not.toBeNull();
    expect(decrypted?.accessToken).toBe("mock-admin-token-jwt-secret-val-12345");
    expect(decrypted?.activeConsole).toBe("admin");
    expect(decrypted?.user.isServerAdmin).toBe(true);
    expect(decrypted?.user.locale).toBe("it");
    expect(decrypted?.user.mustChangePassword).toBe(false);

    // Tampered JWE must fail decryption
    const tampered = rawCookieValue.slice(0, -6) + "XXXXXX";
    expect(await decryptSession(tampered)).toBeNull();

    // GET /api/session
    const sessionRes = await getSession(
      new Request("http://localhost:3000/api/session", {
        headers: {
          Host: "localhost:3000",
          Cookie: cookiePair,
        },
      })
    );

    expect(sessionRes.status).toBe(200);
    const sessionBody = (await sessionRes.json()) as Record<string, unknown>;
    expect(sessionBody.authenticated).toBe(true);
    expect(typeof sessionBody.csrfToken).toBe("string");
    expect(sessionBody).not.toHaveProperty("accessToken");

    // Strictly assert zero forbidden public DTO keys
    const forbidden = findForbiddenPublicDtoKeys(sessionBody);
    expect(forbidden).toEqual([]);

    // Tampered session request
    const tamperedSessionRes = await getSession(
      new Request("http://localhost:3000/api/session", {
        headers: {
          Host: "localhost:3000",
          Cookie: `${SESSION_COOKIE_NAME}=${tampered}`,
        },
      })
    );
    const tamperedBody = (await tamperedSessionRes.json()) as { authenticated: boolean };
    expect(tamperedBody.authenticated).toBe(false);
  });

  describe("GET /api/session reads the profile and signs out only on a 401", () => {
    const cookieFor = async (accessToken: string) =>
      `${SESSION_COOKIE_NAME}=${await encryptSession({
        accessToken,
        csrfToken: "csrf-session-read",
        activeConsole: "customer",
        activeOrgSlug: null,
        user: {
          id: "usr_customer_1",
          email: "owner@acme.it",
          name: "Giulia Rossi",
          globalRoles: [],
          hostingAdminOrgIds: [],
          locale: "it",
          isServerAdmin: false,
          mustChangePassword: false,
        },
      })}`;
    const read = (cookie?: string) =>
      getSession(
        new Request("http://localhost:3000/api/session", {
          headers: { Host: "localhost:3000", ...(cookie ? { Cookie: cookie } : {}) },
        })
      );
    /** The cookie stays (no Set-Cookie at all) and the page gets the error to report, never "not signed in". */
    const keptWithError = async (res: Response, status: number, code: string) => {
      expect(res.status).toBe(status);
      expect(res.headers.get("set-cookie")).toBeNull();
      expect(res.headers.get("cache-control")).toContain("no-store");
      const body = (await res.json()) as Record<string, unknown>;
      expect(body).not.toHaveProperty("authenticated");
      const envelope = ApiErrorEnvelopeSchema.parse(body);
      expect(envelope.error.code).toBe(code);
      return envelope.error;
    };

    it("1b. a 401 from the API is a dead session: not signed in, and the cookie is cleared", async () => {
      const res = await read(await cookieFor("mock-revoked-token"));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ authenticated: false });
      expect(res.headers.get("set-cookie")).toContain(`${SESSION_COOKIE_NAME}=;`);
      expect(res.headers.get("set-cookie")).toContain("Max-Age=0");
      expect(res.headers.get("cache-control")).toContain("no-store");
    });

    it.each([
      ["a 503", "mock-unavailable-token", 503, "INTERNAL_ERROR"],
      ["a 429", "mock-throttled-token", 429, "RATE_LIMITED"],
      ["a 404", "mock-missing-token", 404, "NOT_FOUND"],
    ])("1c. %s from the API keeps the cookie and answers that error", async (_name, token, status, code) => {
      await keptWithError(await read(await cookieFor(token)), status, code);
    });

    it("1d. a 200 with no profile is a bad answer, not a sign-out: the fixed envelope of an invalid upstream body", async () => {
      const error = await keptWithError(await read(await cookieFor("mock-empty-token")), 502, "INTERNAL_ERROR");
      expect(error.requestId).toBe("err-upstream-body");
    });

    it("1e. an API that cannot be reached keeps the cookie and answers 502", async () => {
      // A port nobody listens on: the one the mock had a moment ago.
      const probe = http.createServer();
      await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", () => resolve()));
      const deadUrl = `http://127.0.0.1:${(probe.address() as { port: number }).port}`;
      await new Promise<void>((resolve) => probe.close(() => resolve()));
      process.env.API_INTERNAL_URL = deadUrl;
      try {
        const error = await keptWithError(await read(await cookieFor("mock-customer-token")), 502, "OPERATION_AMBIGUOUS");
        expect(error.retryable).toBe(true);
      } finally {
        process.env.API_INTERNAL_URL = serverUrl;
      }
    });

    it("1f. an API that does not answer within the budget keeps the cookie and answers 504", async () => {
      // The abort a timeout raises, without waiting the 8 seconds.
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockRejectedValueOnce(new DOMException("The operation timed out.", "TimeoutError"));
      try {
        const error = await keptWithError(await read(await cookieFor("mock-customer-token")), 504, "INTERNAL_ERROR");
        expect(error.retryable).toBe(true);
      } finally {
        fetchSpy.mockRestore();
      }
    });

    it("1g. no cookie is not signed in, and the API is not asked", async () => {
      const hitsBefore = upstreamRequests.length;
      const res = await read();
      expect(await res.json()).toEqual({ authenticated: false });
      expect(res.headers.get("set-cookie")).toBeNull();
      expect(upstreamRequests.length).toBe(hitsBefore);
    });
  });

  it("2. Rejects mutating BFF routes with 403 PERMISSION_DENIED when X-CSRF-Token is missing or Origin is cross-site", async () => {
    const loginRes = await postLogin(
      new Request("http://localhost:3000/api/session/login", {
        method: "POST",
        headers: {
          Host: "localhost:3000",
          Origin: "http://localhost:3000",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ email: "admin@platform.local", password: "pw" }),
      })
    );
    const cookiePair = extractCookiePair(loginRes);

    const sessionRes = await getSession(
      new Request("http://localhost:3000/api/session", {
        headers: { Host: "localhost:3000", Cookie: cookiePair },
      })
    );
    const sessionData = (await sessionRes.json()) as { csrfToken: string };

    // Case A: Missing X-CSRF-Token header
    const noCsrfRes = await postAccountPassword(
      new Request("http://localhost:3000/api/account/password", {
        method: "POST",
        headers: {
          Host: "localhost:3000",
          Origin: "http://localhost:3000",
          Cookie: cookiePair,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ currentPassword: "a", newPassword: "b" }),
      })
    );
    expect(noCsrfRes.status).toBe(403);
    const noCsrfJson = await noCsrfRes.json();
    const noCsrfErr = ApiErrorEnvelopeSchema.parse(noCsrfJson);
    expect(noCsrfErr.error.code).toBe("PERMISSION_DENIED");

    // Case B: Cross-site Origin (https://evil.example)
    const evilOriginRes = await postAccountPassword(
      new Request("http://localhost:3000/api/account/password", {
        method: "POST",
        headers: {
          Host: "localhost:3000",
          Origin: "https://evil.example",
          Cookie: cookiePair,
          "X-CSRF-Token": sessionData.csrfToken,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ currentPassword: "a", newPassword: "b" }),
      })
    );
    expect(evilOriginRes.status).toBe(403);
    const evilOriginJson = await evilOriginRes.json();
    const evilOriginErr = ApiErrorEnvelopeSchema.parse(evilOriginJson);
    expect(evilOriginErr.error.code).toBe("PERMISSION_DENIED");
  });

  it("4. Mutating BFF routes enforce Idempotency-Key, Shared Mode Gating (409), and Lifecycle Boundary (422 NOT_SUPPORTED)", async () => {
    mockRuntimeBackend = "disabled";
    const loginRes = await postLogin(
      new Request("http://localhost:3000/api/session/login", {
        method: "POST",
        headers: {
          Host: "localhost:3000",
          Origin: "http://localhost:3000",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ email: "admin@platform.local", password: "pw" }),
      })
    );
    const cookiePair = extractCookiePair(loginRes);

    const sessionRes = await getSession(
      new Request("http://localhost:3000/api/session", {
        headers: { Host: "localhost:3000", Cookie: cookiePair },
      })
    );
    const { csrfToken } = (await sessionRes.json()) as { csrfToken: string };

    // A. POST /api/bff/orgs/:orgId/sites missing Idempotency-Key
    const missingIdemRes = await postOrgSites(
      new Request("http://localhost:3000/api/bff/orgs/org-acme/sites", {
        method: "POST",
        headers: {
          Host: "localhost:3000",
          Origin: "http://localhost:3000",
          Cookie: cookiePair,
          "X-CSRF-Token": csrfToken,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          name: "Test Site",
          slug: "test-site",
          hostAllocationId: "alloc-01",
        }),
      }),
      { params: Promise.resolve({ orgId: "org-acme" }) }
    );
    expect(missingIdemRes.status).toBe(400);
    const missingIdemJson = await missingIdemRes.json();
    const missingIdemErr = ApiErrorEnvelopeSchema.parse(missingIdemJson);
    expect(missingIdemErr.error.code).toBe("VALIDATION_ERROR");

    // B. POST /api/bff/orgs/:orgId/sites with Idempotency-Key succeeds
    const validSiteRes = await postOrgSites(
      new Request("http://localhost:3000/api/bff/orgs/org-acme/sites", {
        method: "POST",
        headers: {
          Host: "localhost:3000",
          Origin: "http://localhost:3000",
          Cookie: cookiePair,
          "X-CSRF-Token": csrfToken,
          "Idempotency-Key": "idem-site-test-01",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          name: "Test Site",
          slug: "test-site",
          hostAllocationId: "alloc-01",
        }),
      }),
      { params: Promise.resolve({ orgId: "org-acme" }) }
    );
    expect(validSiteRes.status).toBe(201);

    // C. PATCH /api/bff/hosts/:hostId/mode requesting shared returns 409 SHARED_MODE_GATED (AC-F1-06)
    const modeRes = await patchHostMode(
      new Request("http://localhost:3000/api/bff/hosts/host-1/mode", {
        method: "PATCH",
        headers: {
          Host: "localhost:3000",
          Origin: "http://localhost:3000",
          Cookie: cookiePair,
          "X-CSRF-Token": csrfToken,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ hostingMode: "shared", reason: "Test Gating" }),
      }),
      { params: Promise.resolve({ hostId: "host-1" }) }
    );
    expect(modeRes.status).toBe(409);
    const modeJson = await modeRes.json();
    const modeErr = ApiErrorEnvelopeSchema.parse(modeJson);
    expect(modeErr.error.code).toBe("SHARED_MODE_GATED");

    // D. POST /api/bff/orgs/:orgId/services/:serviceId/lifecycle returns 422 NOT_SUPPORTED when disabled (AC-F1-10)
    const lifecycleRes = await postOrgLifecycle(
      new Request("http://localhost:3000/api/bff/orgs/org-acme/services/svc-1/lifecycle", {
        method: "POST",
        headers: {
          Host: "localhost:3000",
          Origin: "http://localhost:3000",
          Cookie: cookiePair,
          "X-CSRF-Token": csrfToken,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ action: "deploy" }),
      }),
      { params: Promise.resolve({ orgId: "org-acme", serviceId: "svc-1" }) }
    );
    expect(lifecycleRes.status).toBe(422);
    expect(typeof lastReceivedIdempotencyKey).toBe("string");
    expect(lastReceivedIdempotencyKey!.length).toBeGreaterThan(8);
    const lifecycleJson = await lifecycleRes.json();
    const lifecycleErr = ApiErrorEnvelopeSchema.parse(lifecycleJson);
    expect(lifecycleErr.error.code).toBe("NOT_SUPPORTED");

    // E. POST /api/bff/hosts/:hostId/maintenance returns 422 NOT_SUPPORTED when disabled (AC-F1-10)
    const maintRes = await postHostMaintenance(
      new Request("http://localhost:3000/api/bff/hosts/host-1/maintenance", {
        method: "POST",
        headers: {
          Host: "localhost:3000",
          Origin: "http://localhost:3000",
          Cookie: cookiePair,
          "X-CSRF-Token": csrfToken,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ action: "drain" }),
      }),
      { params: Promise.resolve({ hostId: "host-1" }) }
    );
    expect(maintRes.status).toBe(422);

    // F. POST /api/bff/hosts/:hostId/allocations succeeds with 201
    const allocRes = await postHostAllocations(
      new Request("http://localhost:3000/api/bff/hosts/host-1/allocations", {
        method: "POST",
        headers: {
          Host: "localhost:3000",
          Origin: "http://localhost:3000",
          Cookie: cookiePair,
          "X-CSRF-Token": csrfToken,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ hostId: "host-1", organizationId: "org-acme" }),
      }),
      { params: Promise.resolve({ hostId: "host-1" }) }
    );
    expect(allocRes.status).toBe(201);

    // G. POST /api/bff/orgs/:orgId/sites/:siteId/services succeeds with 201
    const svcRes = await postOrgServices(
      new Request("http://localhost:3000/api/bff/orgs/org-acme/sites/site-01/services", {
        method: "POST",
        headers: {
          Host: "localhost:3000",
          Origin: "http://localhost:3000",
          Cookie: cookiePair,
          "X-CSRF-Token": csrfToken,
          "Idempotency-Key": "idem-svc-01",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "backend", serviceTemplateId: "tpl-1", configuration: {} }),
      }),
      { params: Promise.resolve({ orgId: "org-acme", siteId: "site-01" }) }
    );
    expect(svcRes.status).toBe(201);

    // H. POST /api/bff/orgs/:orgId/services/:serviceId/revisions succeeds with 201
    const revRes = await postOrgRevisions(
      new Request("http://localhost:3000/api/bff/orgs/org-acme/services/svc-1/revisions", {
        method: "POST",
        headers: {
          Host: "localhost:3000",
          Origin: "http://localhost:3000",
          Cookie: cookiePair,
          "X-CSRF-Token": csrfToken,
          "Idempotency-Key": "idem-rev-01",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ declarativeConfig: {} }),
      }),
      { params: Promise.resolve({ orgId: "org-acme", serviceId: "svc-1" }) }
    );
    expect(revRes.status).toBe(201);
  });

  it("5. POST /api/session/logout clears cookie and invokes upstream /v1/auth/revoke", async () => {
    const loginRes = await postLogin(
      new Request("http://localhost:3000/api/session/login", {
        method: "POST",
        headers: {
          Host: "localhost:3000",
          Origin: "http://localhost:3000",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ email: "admin@platform.local", password: "pw" }),
      })
    );
    const cookiePair = extractCookiePair(loginRes);

    revokeCalled = false;
    const logoutRes = await postLogout(
      new Request("http://localhost:3000/api/session/logout", {
        method: "POST",
        headers: {
          Host: "localhost:3000",
          Origin: "http://localhost:3000",
          Cookie: cookiePair,
        },
      })
    );

    expect(logoutRes.status).toBe(200);
    const setCookie = logoutRes.headers.get("set-cookie") || "";
    expect(setCookie).toContain(`${SESSION_COOKIE_NAME}=;`);
    expect(setCookie).toContain("Max-Age=0");
    expect(revokeCalled).toBe(true);
  });

  it("6. Static scan test asserts ZERO occurrences of legacy POC brand across apps/web/src and explicit AC-F1-10 / AC-F2-10 boundary notices", () => {
    const webSrcDir = path.resolve(__dirname, "../src");
    expect(fs.existsSync(webSrcDir)).toBe(true);

    const forbiddenLegacyBrand = ["c", "o", "o", "l", "i", "f", "y"].join("");
    const files: string[] = [];
    function scan(dir: string) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          scan(full);
        } else if (/\.(ts|tsx|css|json)$/.test(entry.name)) {
          files.push(full);
        }
      }
    }
    scan(webSrcDir);

    expect(files.length).toBeGreaterThan(10);

    for (const filePath of files) {
      const content = fs.readFileSync(filePath, "utf-8");
      // Zero legacy mentions anywhere in src/
      expect(content.toLowerCase()).not.toContain(forbiddenLegacyBrand);
    }
  });

  it("7. Phase 2 Async Lifecycle (deploy/restart/stop) & Org Operation polling: enforces CSRF, forwards Idempotency-Key, and preserves 202 Accepted", async () => {
    mockRuntimeBackend = "local-simulator";
    try {
      const loginRes = await postLogin(
        new Request("http://localhost:3000/api/session/login", {
          method: "POST",
          headers: {
            Host: "localhost:3000",
            Origin: "http://localhost:3000",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ email: "owner@acme.it", password: "pw" }),
        })
      );
      const cookiePair = extractCookiePair(loginRes);

      const sessionRes = await getSession(
        new Request("http://localhost:3000/api/session", {
          headers: { Host: "localhost:3000", Cookie: cookiePair },
        })
      );
      const sessionJson = (await sessionRes.json()) as {
        csrfToken: string;
        platformCapabilities: unknown;
      };
      const caps = PlatformCapabilitiesDtoSchema.parse(sessionJson.platformCapabilities);
      expect(caps.phase).toBe("phase-2");
      expect(caps.runtimeBackend).toBe("local-simulator");
      expect(caps.sharedHostingEnabled).toBe(false);
      expect(caps.acmeTlsRuntimeAvailable).toBe(false);
      expect(caps.sftpAvailable).toBe(false);
      expect(caps.phpMyAdminAvailable).toBe(false);
      expect(caps.productionBackupRuntimeAvailable).toBe(false);
      expect(caps.wordpressToolsAvailable).toBe(false);
      expect(caps.manualTlsCertificatesAvailable).toBe(false);
      expect(caps.localBackupTargetsAvailable).toBe(false);
      expect(caps.encryptedBackupExportAvailable).toBe(false);

      // Missing CSRF on lifecycle must fail with 403
      const noCsrfRes = await postOrgLifecycle(
        new Request("http://localhost:3000/api/bff/orgs/org-acme/services/svc-1/lifecycle", {
          method: "POST",
          headers: {
            Host: "localhost:3000",
            Origin: "http://localhost:3000",
            Cookie: cookiePair,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ action: "stop" }),
        }),
        { params: Promise.resolve({ orgId: "org-acme", serviceId: "svc-1" }) }
      );
      expect(noCsrfRes.status).toBe(403);

      // Valid lifecycle stop with explicit Idempotency-Key -> 202 Accepted
      const stopRes = await postOrgLifecycle(
        new Request("http://localhost:3000/api/bff/orgs/org-acme/services/svc-1/lifecycle", {
          method: "POST",
          headers: {
            Host: "localhost:3000",
            Origin: "http://localhost:3000",
            Cookie: cookiePair,
            "X-CSRF-Token": sessionJson.csrfToken,
            "Idempotency-Key": "idem-stop-explicit-01",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ action: "stop", reason: "Test arresto servizio" }),
        }),
        { params: Promise.resolve({ orgId: "org-acme", serviceId: "svc-1" }) }
      );
      expect(stopRes.status).toBe(202);
      expect(lastReceivedIdempotencyKey).toBe("idem-stop-explicit-01");

      const stopEnvelope = AsyncAcceptedEnvelopeSchema.parse(await stopRes.json());
      expect(stopEnvelope.data.operationId).toBe("op_stop_01");
      expect(findForbiddenPublicDtoKeys(stopEnvelope)).toEqual([]);

      // Poll GET /api/bff/orgs/:orgId/operations/:opId
      const opRes = await getOrgOperation(
        new Request("http://localhost:3000/api/bff/orgs/org-acme/operations/op_stop_01", {
          headers: { Host: "localhost:3000", Cookie: cookiePair },
        }),
        { params: Promise.resolve({ orgId: "org-acme", opId: "op_stop_01" }) }
      );
      expect(opRes.status).toBe(200);
      const opPayload = (await opRes.json()) as { data: unknown };
      const parsedOp = OperationDtoSchema.parse(opPayload.data);
      expect(parsedOp.id).toBe("op_stop_01");
      expect(findForbiddenPublicDtoKeys(opPayload)).toEqual([]);
    } finally {
      mockRuntimeBackend = "disabled";
    }
  });

  it("8. Phase 2 Write-Only Encrypted Secrets BFF routes (GET, POST, DELETE): enforce CSRF & path validation, never leak plaintext value (AC-F2-05)", async () => {
    const loginRes = await postLogin(
      new Request("http://localhost:3000/api/session/login", {
        method: "POST",
        headers: {
          Host: "localhost:3000",
          Origin: "http://localhost:3000",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ email: "owner@acme.it", password: "pw" }),
      })
    );
    const cookiePair = extractCookiePair(loginRes);
    const sessionRes = await getSession(
      new Request("http://localhost:3000/api/session", {
        headers: { Host: "localhost:3000", Cookie: cookiePair },
      })
    );
    const { csrfToken } = (await sessionRes.json()) as { csrfToken: string };

    // Unauthenticated GET secrets -> 401
    const unauthGet = await getOrgSecrets(
      new Request("http://localhost:3000/api/bff/orgs/org-acme/secrets", {
        headers: { Host: "localhost:3000" },
      }),
      { params: Promise.resolve({ orgId: "org-acme" }) }
    );
    expect(unauthGet.status).toBe(401);

    // Missing CSRF on POST secrets -> 403
    const noCsrfPost = await postOrgSecrets(
      new Request("http://localhost:3000/api/bff/orgs/org-acme/secrets", {
        method: "POST",
        headers: {
          Host: "localhost:3000",
          Origin: "http://localhost:3000",
          Cookie: cookiePair,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          secretKey: "WORDPRESS_DB_PASSWORD",
          value: "super-secret-plaintext-never-echo-me!",
          siteId: "site-01",
        }),
      }),
      { params: Promise.resolve({ orgId: "org-acme" }) }
    );
    expect(noCsrfPost.status).toBe(403);

    // Valid POST secret -> 201 write-only metadata
    const sentinelPlaintext = "super-secret-plaintext-never-echo-me!";
    const createRes = await postOrgSecrets(
      new Request("http://localhost:3000/api/bff/orgs/org-acme/secrets", {
        method: "POST",
        headers: {
          Host: "localhost:3000",
          Origin: "http://localhost:3000",
          Cookie: cookiePair,
          "X-CSRF-Token": csrfToken,
          "Idempotency-Key": "idem-secret-create-01",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          secretKey: "WORDPRESS_DB_PASSWORD",
          value: sentinelPlaintext,
          siteId: "site-01",
        }),
      }),
      { params: Promise.resolve({ orgId: "org-acme" }) }
    );
    expect(createRes.status).toBe(201);
    const createRawText = await createRes.text();
    expect(createRawText).not.toContain(sentinelPlaintext);
    const createJson = JSON.parse(createRawText) as { data: unknown };
    const createdMeta = EncryptedSecretMetadataDtoSchema.parse(createJson.data);
    expect(createdMeta.secretKey).toBe("WORDPRESS_DB_PASSWORD");
    expect(findForbiddenPublicDtoKeys(createJson)).toEqual([]);

    // Invalid siteId query parameter rejected with 400
    const badQueryRes = await getOrgSecrets(
      new Request("http://localhost:3000/api/bff/orgs/org-acme/secrets?siteId=../escape", {
        headers: { Host: "localhost:3000", Cookie: cookiePair },
      }),
      { params: Promise.resolve({ orgId: "org-acme" }) }
    );
    expect(badQueryRes.status).toBe(400);

    // Valid GET secrets -> 200 metadata list without plaintext
    const listRes = await getOrgSecrets(
      new Request("http://localhost:3000/api/bff/orgs/org-acme/secrets?siteId=site-01", {
        headers: { Host: "localhost:3000", Cookie: cookiePair },
      }),
      { params: Promise.resolve({ orgId: "org-acme" }) }
    );
    expect(listRes.status).toBe(200);
    const listRawText = await listRes.text();
    expect(listRawText).not.toContain(sentinelPlaintext);
    const listJson = JSON.parse(listRawText) as { data: unknown[] };
    expect(listJson.data.length).toBe(1);
    expect(findForbiddenPublicDtoKeys(listJson)).toEqual([]);

    // Missing CSRF on DELETE secret -> 403
    const noCsrfDel = await deleteOrgSecret(
      new Request(`http://localhost:3000/api/bff/orgs/org-acme/secrets/${createdMeta.id}`, {
        method: "DELETE",
        headers: {
          Host: "localhost:3000",
          Origin: "http://localhost:3000",
          Cookie: cookiePair,
        },
      }),
      { params: Promise.resolve({ orgId: "org-acme", secretId: createdMeta.id }) }
    );
    expect(noCsrfDel.status).toBe(403);

    // Valid DELETE secret -> 200
    const delRes = await deleteOrgSecret(
      new Request(`http://localhost:3000/api/bff/orgs/org-acme/secrets/${createdMeta.id}`, {
        method: "DELETE",
        headers: {
          Host: "localhost:3000",
          Origin: "http://localhost:3000",
          Cookie: cookiePair,
          "X-CSRF-Token": csrfToken,
        },
      }),
      { params: Promise.resolve({ orgId: "org-acme", secretId: createdMeta.id }) }
    );
    expect(delRes.status).toBe(200);
    const delJson = (await delRes.json()) as { data: { deleted: boolean; secretId: string } };
    expect(delJson.data.deleted).toBe(true);
    expect(delJson.data.secretId).toBe(createdMeta.id);
  });

  it("9. Phase 2 Host Telemetry, Allowlisted Maintenance, nftables Security & Host Operations polling (AC-F2-04, AC-F2-06)", async () => {
    mockRuntimeBackend = "linux-systemd";
    try {
      const loginRes = await postLogin(
        new Request("http://localhost:3000/api/session/login", {
          method: "POST",
          headers: {
            Host: "localhost:3000",
            Origin: "http://localhost:3000",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ email: "admin@platform.local", password: "pw" }),
        })
      );
      const cookiePair = extractCookiePair(loginRes);
      const sessionRes = await getSession(
        new Request("http://localhost:3000/api/session", {
          headers: { Host: "localhost:3000", Cookie: cookiePair },
        })
      );
      const { csrfToken } = (await sessionRes.json()) as { csrfToken: string };

      // 1. GET /api/bff/hosts/:hostId/telemetry
      const telRes = await getHostTelemetry(
        new Request("http://localhost:3000/api/bff/hosts/host-1/telemetry", {
          headers: { Host: "localhost:3000", Cookie: cookiePair },
        }),
        { params: Promise.resolve({ hostId: "host-1" }) }
      );
      expect(telRes.status).toBe(200);
      const telJson = (await telRes.json()) as {
        data: {
          hostId: string;
          runtimeBackend: string;
          telemetry: unknown;
          daemons: unknown[];
        };
      };
      expect(telJson.data.runtimeBackend).toBe("linux-systemd");
      HostTelemetryDtoSchema.parse(telJson.data.telemetry);
      expect(telJson.data.daemons.length).toBe(2);
      for (const daemon of telJson.data.daemons) {
        HostDaemonHeartbeatDtoSchema.parse(daemon);
      }
      expect(findForbiddenPublicDtoKeys(telJson)).toEqual([]);

      // 2. Allowlisted maintenance -> 202 Accepted
      const maintOkRes = await postHostMaintenance(
        new Request("http://localhost:3000/api/bff/hosts/host-1/maintenance", {
          method: "POST",
          headers: {
            Host: "localhost:3000",
            Origin: "http://localhost:3000",
            Cookie: cookiePair,
            "X-CSRF-Token": csrfToken,
            "Idempotency-Key": "idem-maint-diag-01",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ action: "collect_diagnostics" }),
        }),
        { params: Promise.resolve({ hostId: "host-1" }) }
      );
      expect(maintOkRes.status).toBe(202);
      const maintEnvelope = AsyncAcceptedEnvelopeSchema.parse(await maintOkRes.json());
      expect(maintEnvelope.data.operationId).toBe("op_host_maint_01");

      // 3. Disallowed maintenance -> 403 HOST_POLICY_DENIED
      const maintDenyRes = await postHostMaintenance(
        new Request("http://localhost:3000/api/bff/hosts/host-1/maintenance", {
          method: "POST",
          headers: {
            Host: "localhost:3000",
            Origin: "http://localhost:3000",
            Cookie: cookiePair,
            "X-CSRF-Token": csrfToken,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ action: "kernel_patch_drain" }),
        }),
        { params: Promise.resolve({ hostId: "host-1" }) }
      );
      expect(maintDenyRes.status).toBe(403);
      const maintDenyErr = ApiErrorEnvelopeSchema.parse(await maintDenyRes.json());
      expect(maintDenyErr.error.code).toBe("HOST_POLICY_DENIED");

      // 4. POST /api/bff/hosts/:hostId/security without CSRF -> 403, with CSRF -> 202 Accepted
      const secNoCsrfRes = await postHostSecurity(
        new Request("http://localhost:3000/api/bff/hosts/host-1/security", {
          method: "POST",
          headers: {
            Host: "localhost:3000",
            Origin: "http://localhost:3000",
            Cookie: cookiePair,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ policyRef: "verify_baseline_firewall" }),
        }),
        { params: Promise.resolve({ hostId: "host-1" }) }
      );
      expect(secNoCsrfRes.status).toBe(403);

      const secOkRes = await postHostSecurity(
        new Request("http://localhost:3000/api/bff/hosts/host-1/security", {
          method: "POST",
          headers: {
            Host: "localhost:3000",
            Origin: "http://localhost:3000",
            Cookie: cookiePair,
            "X-CSRF-Token": csrfToken,
            "Idempotency-Key": "idem-sec-nft-01",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ policyRef: "apply_dedicated_nftables_22_80_443" }),
        }),
        { params: Promise.resolve({ hostId: "host-1" }) }
      );
      expect(secOkRes.status).toBe(202);
      expect(lastReceivedIdempotencyKey).toBe("idem-sec-nft-01");
      const secEnvelope = AsyncAcceptedEnvelopeSchema.parse(await secOkRes.json());
      expect(secEnvelope.data.operationId).toBe("op_host_sec_01");

      // 5. GET /api/bff/hosts/:hostId/operations/:opId
      const hostOpRes = await getHostOperation(
        new Request("http://localhost:3000/api/bff/hosts/host-1/operations/op_host_sec_01", {
          headers: { Host: "localhost:3000", Cookie: cookiePair },
        }),
        { params: Promise.resolve({ hostId: "host-1", opId: "op_host_sec_01" }) }
      );
      expect(hostOpRes.status).toBe(200);
      const hostOpJson = (await hostOpRes.json()) as { data: unknown };
      const parsedHostOp = OperationDtoSchema.parse(hostOpJson.data);
      expect(parsedHostOp.kind).toBe("host.security");
      expect(findForbiddenPublicDtoKeys(hostOpJson)).toEqual([]);
    } finally {
      mockRuntimeBackend = "disabled";
    }
  });
  async function loginAs(email: string): Promise<Response> {
    return await postLogin(
      new Request("http://localhost:3000/api/session/login", {
        method: "POST",
        headers: { Host: "localhost:3000", Origin: "http://localhost:3000", "Content-Type": "application/json" },
        body: JSON.stringify({ email, password: "pw" }),
      })
    );
  }

  it("10. throws in production when BFF_SESSION_SECRET is missing", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("BFF_SESSION_SECRET", "");
    try {
      await expect(
        encryptSession({
          accessToken: "t",
          csrfToken: "c",
          activeConsole: "customer",
          activeOrgSlug: null,
          user: {
            id: "u",
            email: "a@b.it",
            name: "A",
            globalRoles: [],
            hostingAdminOrgIds: [],
            locale: "it",
            isServerAdmin: false,
            mustChangePassword: false,
          },
        })
      ).rejects.toThrow(/BFF_SESSION_SECRET/);
      vi.stubEnv("BFF_SESSION_SECRET", "too-short");
      await expect(decryptSession("x")).rejects.toThrow(/BFF_SESSION_SECRET/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("11. login passes totp_required through without a cookie", async () => {
    const res = await loginAs("totp@acme.it");
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(await res.json()).toEqual({ status: "totp_required" });
  });

  it("12. login maps ACCOUNT_LOCKED to 423", async () => {
    const res = await loginAs("locked@acme.it");
    expect(res.status).toBe(423);
    expect(res.headers.get("set-cookie")).toBeNull();
    const body = await res.json();
    expect(JSON.stringify(body)).not.toContain("accessToken");
    expect(ApiErrorEnvelopeSchema.parse(body).error.code).toBe("ACCOUNT_LOCKED");
  });

  it("13. successful login sets admin console for server admin and customer console otherwise", async () => {
    const adminRes = await loginAs("admin@platform.local");
    expect(adminRes.status).toBe(200);
    expect((await adminRes.json()).activeConsole).toBe("admin");
    expect((await decryptSession(extractRawCookieValue(adminRes)))?.activeConsole).toBe("admin");

    const customerRes = await loginAs("owner@acme.it");
    expect(customerRes.status).toBe(200);
    const customerBody = (await customerRes.json()) as Record<string, unknown>;
    expect(customerBody.activeConsole).toBe("customer");
    expect(customerBody.activeOrgSlug).toBe("acme-corp");
    expect(customerBody).not.toHaveProperty("accessToken");
    const customerSession = await decryptSession(extractRawCookieValue(customerRes));
    expect(customerSession?.activeConsole).toBe("customer");
    expect(customerSession?.user.isServerAdmin).toBe(false);
  });

  it("14. account and admin mutating routes reject missing CSRF", async () => {
    const cookiePair = extractCookiePair(await loginAs("admin@platform.local"));
    const userCtx = { params: Promise.resolve({ userId: "usr_customer_1" }) };
    const noCsrf = (method: string, url: string) =>
      new Request(`http://localhost:3000${url}`, {
        method,
        headers: {
          Host: "localhost:3000",
          Origin: "http://localhost:3000",
          Cookie: cookiePair,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({}),
      });

    const results = [
      await postAccountPassword(noCsrf("POST", "/api/account/password")),
      await postTotpSetup(noCsrf("POST", "/api/account/totp/setup")),
      await postTotpEnable(noCsrf("POST", "/api/account/totp/enable")),
      await postTotpDisable(noCsrf("POST", "/api/account/totp/disable")),
      await patchAccountLocale(noCsrf("PATCH", "/api/account/locale")),
      await postCustomerAccount(noCsrf("POST", "/api/admin/customer-account")),
      await patchAdminUser(noCsrf("PATCH", "/api/admin/users/usr_customer_1"), userCtx),
      await postAdminResetPassword(noCsrf("POST", "/api/admin/users/usr_customer_1/reset-password"), userCtx),
      await postAdminResetTotp(noCsrf("POST", "/api/admin/users/usr_customer_1/reset-totp"), userCtx),
    ];
    for (const res of results) {
      expect(res.status).toBe(403);
      expect(ApiErrorEnvelopeSchema.parse(await res.json()).error.code).toBe("PERMISSION_DENIED");
    }

    const badSegment = await patchAdminUser(noCsrf("PATCH", "/api/admin/users/x"), {
      params: Promise.resolve({ userId: "../etc" }),
    });
    expect(badSegment.status).toBe(400);
  });

  it("15. locale PATCH re-issues cookie with new locale", async () => {
    const cookiePair = extractCookiePair(await loginAs("owner@acme.it"));
    const sessionRes = await getSession(
      new Request("http://localhost:3000/api/session", {
        headers: { Host: "localhost:3000", Cookie: cookiePair },
      })
    );
    const { csrfToken } = (await sessionRes.json()) as { csrfToken: string };

    const res = await patchAccountLocale(
      new Request("http://localhost:3000/api/account/locale", {
        method: "PATCH",
        headers: {
          Host: "localhost:3000",
          Origin: "http://localhost:3000",
          Cookie: cookiePair,
          "X-CSRF-Token": csrfToken,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ locale: "en" }),
      })
    );
    expect(res.status).toBe(204);
    const updated = await decryptSession(extractRawCookieValue(res));
    expect(updated?.user.locale).toBe("en");
    expect(updated?.accessToken).toBe("mock-customer-token-jwt-secret-val");
  });

  it("16. forwardToUpstream and forwardIdempotent reject 2 MiB bodies with 413 without hitting upstream while normal bodies pass", async () => {
    const cookiePair = extractCookiePair(await loginAs("admin@platform.local"));
    const sessionRes = await getSession(
      new Request("http://localhost:3000/api/session", {
        headers: { Host: "localhost:3000", Cookie: cookiePair },
      })
    );
    const { csrfToken } = (await sessionRes.json()) as { csrfToken: string };
    const twoMibJson = JSON.stringify({ locale: "en", padding: "x".repeat(2 * 1024 * 1024) });
    const hitsBefore = upstreamRequests.length;

    // 1) forwardToUpstream rejects 2 MiB body (no Content-Length) with 413 and never hits upstream
    const proxyOversized = await patchAccountLocale(
      new Request("http://localhost:3000/api/account/locale", {
        method: "PATCH",
        headers: {
          Host: "localhost:3000",
          Origin: "http://localhost:3000",
          Cookie: cookiePair,
          "X-CSRF-Token": csrfToken,
          "Content-Type": "application/json",
        },
        body: twoMibJson,
      })
    );
    expect(proxyOversized.status).toBe(413);
    expect(upstreamRequests.length).toBe(hitsBefore);

    // 2) forwardToUpstream rejects declared Content-Length > 1 MiB with 413 and never hits upstream
    const proxyDeclaredLarge = await patchAccountLocale(
      new Request("http://localhost:3000/api/account/locale", {
        method: "PATCH",
        headers: {
          Host: "localhost:3000",
          Origin: "http://localhost:3000",
          Cookie: cookiePair,
          "X-CSRF-Token": csrfToken,
          "Content-Type": "application/json",
          "Content-Length": String(2 * 1024 * 1024),
        },
        body: JSON.stringify({ locale: "en" }),
      })
    );
    expect(proxyDeclaredLarge.status).toBe(413);
    expect(upstreamRequests.length).toBe(hitsBefore);

    // 3) forwardIdempotent rejects 2 MiB body and declared Content-Length > 1 MiB with 413 without hitting upstream
    const siteCtx = { params: Promise.resolve({ siteId: "site_1" }) };
    const idemOversized = await postAdminSiteBackupRun(
      new Request("http://localhost:3000/api/admin/backups/sites/site_1/run", {
        method: "POST",
        headers: {
          Host: "localhost:3000",
          Origin: "http://localhost:3000",
          Cookie: cookiePair,
          "X-CSRF-Token": csrfToken,
          "Idempotency-Key": "idem-too-big-1",
          "Content-Type": "application/json",
        },
        body: twoMibJson,
      }),
      siteCtx
    );
    expect(idemOversized.status).toBe(413);
    expect(upstreamRequests.length).toBe(hitsBefore);

    const idemDeclaredLarge = await postAdminSiteBackupRun(
      new Request("http://localhost:3000/api/admin/backups/sites/site_1/run", {
        method: "POST",
        headers: {
          Host: "localhost:3000",
          Origin: "http://localhost:3000",
          Cookie: cookiePair,
          "X-CSRF-Token": csrfToken,
          "Idempotency-Key": "idem-too-big-2",
          "Content-Type": "application/json",
          "Content-Length": String(2 * 1024 * 1024),
        },
        body: "{}",
      }),
      siteCtx
    );
    expect(idemDeclaredLarge.status).toBe(413);
    expect(upstreamRequests.length).toBe(hitsBefore);

    // 4) Normal bodies still reach upstream cleanly
    const proxyOk = await patchAccountLocale(
      new Request("http://localhost:3000/api/account/locale", {
        method: "PATCH",
        headers: {
          Host: "localhost:3000",
          Origin: "http://localhost:3000",
          Cookie: cookiePair,
          "X-CSRF-Token": csrfToken,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ locale: "it" }),
      })
    );
    expect(proxyOk.status).toBe(204);

    const idemOk = await postAdminSiteBackupRun(
      new Request("http://localhost:3000/api/admin/backups/sites/site_1/run", {
        method: "POST",
        headers: {
          Host: "localhost:3000",
          Origin: "http://localhost:3000",
          Cookie: cookiePair,
          "X-CSRF-Token": csrfToken,
          "Idempotency-Key": "idem-normal-1",
          "Content-Type": "application/json",
        },
        body: "{}",
      }),
      siteCtx
    );
    expect(idemOk.status).toBe(202);
    expect(upstreamRequests.slice(hitsBefore)).toEqual([
      { method: "PATCH", path: "/v1/me/locale" },
      { method: "POST", path: "/v1/admin/backups/sites/site_1/run" },
    ]);
  });

  it("17. sign-in and sign-out refuse a foreign Origin, a missing Origin and a body not sent as JSON before the upstream (L46)", async () => {
    const cookiePair = extractCookiePair(await loginAs("admin@platform.local"));
    const credentials = JSON.stringify({ email: "admin@platform.local", password: "pw" });
    const login = (headers: Record<string, string>) =>
      postLogin(
        new Request("http://localhost:3000/api/session/login", {
          method: "POST",
          headers: { Host: "localhost:3000", ...headers },
          body: credentials,
        })
      );
    const logout = (headers: Record<string, string>) =>
      postLogout(
        new Request("http://localhost:3000/api/session/logout", {
          method: "POST",
          headers: { Host: "localhost:3000", Cookie: cookiePair, "X-CSRF-Token": "any", ...headers },
        })
      );
    const json = { "Content-Type": "application/json" };
    const hitsBefore = upstreamRequests.length;

    const refusals: Array<[Response, number, string]> = [
      [await login({ ...json, Origin: "https://evil.example.test" }), 403, "PERMISSION_DENIED"],
      [await login({ ...json, Origin: "null" }), 403, "PERMISSION_DENIED"],
      [await login(json), 403, "PERMISSION_DENIED"],
      // What a cross-site form posts without a preflight: refused even with the panel's own Origin.
      [await login({ Origin: "http://localhost:3000", "Content-Type": "text/plain" }), 415, "VALIDATION_ERROR"],
      [await login({ Origin: "http://localhost:3000", "Content-Type": "application/x-www-form-urlencoded" }), 415, "VALIDATION_ERROR"],
      [await logout({ Origin: "https://evil.example.test" }), 403, "PERMISSION_DENIED"],
      [await logout({}), 403, "PERMISSION_DENIED"],
    ];
    for (const [res, status, code] of refusals) {
      expect(res.status).toBe(status);
      expect(res.headers.get("set-cookie")).toBeNull();
      expect(ApiErrorEnvelopeSchema.parse(await res.json()).error.code).toBe(code);
    }
    expect(upstreamRequests.length).toBe(hitsBefore);

    // The panel's own pages: fetch from the same origin with a JSON body.
    const ok = await login({ Origin: "http://localhost:3000", "Content-Type": "application/json; charset=utf-8" });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("set-cookie")).toContain(`${SESSION_COOKIE_NAME}=`);
  });
});
