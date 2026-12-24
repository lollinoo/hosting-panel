# Multi-Node & High Availability Architecture

Hosting Panel scales from a single VPS to multi-provider **Cluster**s using native Docker Engine orchestration over a panel-managed WireGuard mesh—avoiding Kubernetes or Docker Swarm overhead on modest Linux VPS nodes.

---

## Multi-Node Topology

```mermaid
flowchart LR
    Internet((Internet)) -->|HTTPS :443| Edge1["Edge Node A (Fault Domain 1)"]
    Internet -->|HTTPS :443| Edge2["Edge Node B (Fault Domain 2)"]

    subgraph CP["Control Plane (HA Leader-Elected)"]
        API["hp-api + ACME Broker + DNS Reconciler"]
        PG[("PostgreSQL 18")]
        API --> PG
    end

    subgraph Mesh["Encrypted WireGuard Mesh (hp-wg0, UDP 51820)"]
        Edge1 <-->|East-West HTTP| W1["Worker Node 1 (FD 1)"]
        Edge1 <-->|East-West HTTP| W2["Worker Node 2 (FD 2)"]
        Edge2 <-->|East-West HTTP| W1
        Edge2 <-->|East-West HTTP| W2
        W1 <--> Data["Data Node (Managed Services)"]
        W2 <--> Data
    end

    W1 -.->|"Outbound HTTPS SSE + Ed25519"| API
    W2 -.->|"Outbound HTTPS SSE + Ed25519"| API
    Edge1 -.->|"Outbound HTTPS SSE + Ed25519"| API
    Edge2 -.->|"Outbound HTTPS SSE + Ed25519"| API
    API -.->|"Live DNS Failover (HTTPS)"| DNS["Cloudflare / Hetzner / OVH DNS"]
```

---

## 1. Outbound-Only Worker Control Channel

Remote **Node**s never expose Docker Engine or IPC ports to the internet.

1. During onboarding, a **Node** enrolls once against `POST /v1/nodes/enroll` with a single-use token and generates local **Ed25519** + **WireGuard** keys (`0600`).
2. `hp-docker-executor` and `hp-host-agent` maintain a persistent **outbound HTTPS SSE stream** to `/v1/internal/node-tunnel/:nodeId/stream` and post signed replies to `/v1/internal/node-tunnel/:nodeId/reply/:requestId`.
3. On the **Control Plane**, Traefik exposes only those path-scoped machine endpoints (`enroll`, `node-tunnel`, `bootstrap-script`) to `hp-api` over the internal Docker bridge (`HP_API_INTERNAL_BIND_ADDRESS`, guarded by `nftables`). Admin and customer API routes remain unreachable directly from the internet.
4. Staging or private Control Plane certificates use explicit **SHA-256 TLS CA pinning** (`/etc/hosting-panel/cp-tls-ca.pem` via `NODE_EXTRA_CA_CERTS`)—TLS verification is never disabled.

This design works seamlessly across `public-direct`, `nat-outbound`, and `nat-port-forwarded` network profiles.

---

## 2. WireGuard Mesh (`hp-wg0`)

- The **Control Plane** coordinates peer public keys, allowed IPs, and endpoints across every **Node** in a **Cluster**.
- Each **Node**'s `hp-host-agent` applies live peer updates atomically with `/usr/bin/wg syncconf` (no interface teardown, zero shell).
- East-west traffic between **Edge Node**s, **Worker Node**s, and **Data Node**s travels encrypted over WireGuard regardless of whether nodes live on different hosting providers.

---

## 3. Centralized ACME Broker, Edge TLS, and Live DNS Failover

Multi-node HTTPS works without sharing ACME state files across disks:

- **Centralized ACME Broker:** The **Control Plane** (`hp-api`) manages Let's Encrypt accounts and certificate issuance centrally (HTTP-01 challenges arriving at any **Edge Node** are forwarded privately to the **Control Plane** over WireGuard).
- **Certificate renewal** runs at startup and hourly on a serving Linux control plane. The leader renews active ACME certificates with automatic renewal enabled during the last third of their lifetime, up to 30 days before expiry. Each renewal uses the original challenge method and keeps the existing certificate ID. A failed authorization leaves the active version in service.
- **Automated DNS-01** uses the configured Cloudflare, Hetzner DNS or OVH adapter. Wildcards require DNS-01. The broker adds a separate TXT record, waits for the configured resolvers to see the proof, and removes only its own record. Check for `acme_txt_cleanup_failed` after a provider outage. Existing HTTP-01 certificates keep their original method.
- **Manual DNS-01** keeps one expiring order per site address in PostgreSQL. The broker checks the operator’s TXT record before submitting the challenge. The validated certificate goes into the manual TLS inventory for explicit assignment and manual renewal.
- **Per-Edge TLS Distribution:** Issued certificates are pushed to every healthy **Edge Node**'s read-only Traefik dynamic store via the signed control channel.
- **Edge Route Reconciler:** Continuously syncs **Workload** upstream WireGuard targets onto **Edge Node** Traefik configs so traffic routes only to healthy **Replica**s.
- **Live DNS Failover:** A leader-elected reconciler monitors **Edge Node** health and updates public `A` / `AAAA` DNS records automatically via built-in HTTPS adapters restricted strictly to closed provider origins:
  - Cloudflare (`api.cloudflare.com`)
  - Hetzner DNS (`dns.hetzner.com`)
  - OVH (`eu.api.ovh.com`, `ca.api.ovh.com`, `api.us.ovhcloud.com`)

---

## 4. HA Tiers, Managed Services, and Fencing Epoch

### Workload HA Tiers

| HA Tier | Replicas | Failover behavior | Backup Target requirement |
| :--- | :---: | :--- | :--- |
| **`single`** | 1 | Manual restart or site move | Local or S3 **Backup Target** |
| **`warm-failover`** | 1 active + standby | Periodic automated sync (`5`, `15`, `30`, or `60` min) with standby promotion/restore | Off-node S3 **Backup Target** in a separate **Fault Domain** |
| **`active-active`** | 2+ live | Concurrent serving across **Node**s / **Fault Domain**s via **Edge Node**s | Off-node S3 **Backup Target** in a separate **Fault Domain** |

### Managed Services
Stateful services (`postgres-ha`, `mariadb-ha`, `s3-ha`, `valkey-ha`) run on `data` **Node**s, expose deterministic endpoints to bound **Workload**s, and track `credentialVersion` and `fencingEpoch` cleanly without ever leaking credentials in public DTOs.

### Fencing Epoch (Split-Brain Protection)
Every HA **Workload** and **Managed Service** carries a monotonically increasing **`fencingEpoch`**. If a partitioned **Node** loses quorum and later reconnects, any stale command or write bearing an older epoch is rejected so split-brain corruption cannot occur.

### Control Plane High Availability
Setting `HP_CONTROL_PLANE_HA=true` enables PostgreSQL lease-based leader election across multiple stateless `hp-api` / `hp-web` instances so periodic loops (Outbox processing, Edge route reconciliation, DNS failover, warm-failover sync, ACME renewals, notifications) run on exactly one active leader at a time.

A running job renews its lease every third of the lease duration. Renewal requires the original holder, fencing token and an unexpired lease. PostgreSQL supplies the lease clock. Both standalone queries and explicit transactions verify the holder, token and expiry under a shared row lock before commit. A failed check rolls back the transaction and cancels the run. Shutdown also cancels active runs. External calls already in flight can still finish. Their targets must enforce workload fencing epochs or idempotency before applying changes.

### Site Move & Host Drain
Operators can **drain** a **Node** (blocking new placements while keeping existing workloads serving) and **move** WordPress sites cleanly to another healthy **Node** in the **Cluster** before maintenance or decommissioning.
