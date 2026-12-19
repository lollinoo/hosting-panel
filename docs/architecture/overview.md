# Architecture Overview

Hosting Panel separates **management** (**Control Plane**) from **runtime execution** (**Data Plane**) using three isolated privilege domains. A single-server installation and a multi-node cluster run the exact same architecture—a single server is simply a 1-**Node** **Cluster** running all roles locally.

---

## High-Level Topology

```mermaid
flowchart TB
    Browser["Browser (Admin / Customer)"] -->|HTTPS :443| Traefik["Traefik v3 Ingress (Zero-Sock, :ro dynamic files)"]

    subgraph CP["Control Plane (Zero Docker Socket)"]
        Web["hp-web (Next.js 16 + JWE BFF)"]
        API["hp-api (NestJS 12 / Fastify 5 + Outbox Worker)"]
        PG[("PostgreSQL 18 (Desired State, Outbox, Audit, Encrypted Secrets)")]
        Web -->|"HTTP 127.0.0.1:4000"| API
        API --> PG
    end

    Traefik -->|"Panel traffic"| Web
    Traefik -->|"Path-scoped node APIs only"| API

    subgraph DP["Data Plane (Per Node)"]
        Exec["hp-docker-executor (Isolated non-root daemon)"]
        Agent["hp-host-agent (Minimal-cap telemetry & nftables)"]
        Docker["Docker Engine REST API (/var/run/docker.sock)"]
        Sites["Tenant Workloads (WordPress / App Stacks)"]
        Exec --> Docker
        Docker --> Sites
        Exec -.->|"Atomic POSIX rename"| Traefik
    end

    API -->|"Signed IPC (Local UDS 0660 or Remote SSE/Ed25519 Tunnel)"| Exec
    API -->|"Signed IPC (Local UDS 0660 or Remote SSE/Ed25519 Tunnel)"| Agent
    Traefik -->|"Isolated per-site / per-app edge networks"| Sites
```

---

## Core Architectural Pillars

### 1. Control Plane vs. Data Plane Independence (`CP-01`)
Live customer traffic flows directly from Traefik (`hp_ingress_proxy`) to customer containers over isolated Docker bridge networks. If `hp-web`, `hp-api`, PostgreSQL, `hp-docker-executor`, or `hp-host-agent` stop or restart, **running websites and applications stay 100% online with zero container restarts**.

### 2. Three Privilege Domains ("Split Agents")
No single process holds both HTTP exposure and host/Docker privileges:

| Process | Linux User | Capabilities / Access | Responsibility |
| :--- | :--- | :--- | :--- |
| **`hp-web`** | `hp-web` | Zero capabilities; no `docker.sock` | Next.js 16 UI + `HttpOnly` JWE BFF proxy to `hp-api`. |
| **`hp-api`** | `hp-api` | Zero capabilities; no `docker.sock` | Auth, RBAC/ABAC, policy validation, scheduling, Outbox worker, reconcilers, ACME broker, DNS failover. |
| **`hp-docker-executor`** | `hp-executor` | Sole process accessing `/var/run/docker.sock` | Compiles signed plans into hardened Docker Engine REST calls, manages volumes, backups, and writes Traefik dynamic YAML atomically. |
| **`hp-host-agent`** | `hp-agent` | Minimal (`CAP_NET_ADMIN`, `CAP_DAC_READ_SEARCH`), zero shell (`execFile` only) | Reads `/proc` & disk telemetry, manages `nftables`, verifies `shared-readiness` gates, syncs WireGuard (`wg syncconf`), and triggers fixed root `systemd` path units. |

### 3. Zero-Socket Traefik Ingress
`hp_ingress_proxy` (Traefik v3) **never mounts `/var/run/docker.sock`**. Instead, `hp-docker-executor` renders route and TLS configuration files (`hp-panel.yml`, per-site routes, `app_<stackId>.yml`, manual PEM certs) and swaps them via atomic POSIX `rename` into a directory mounted **read-only (`:ro`)** inside Traefik.

### 4. Asynchronous Outbox, Safe Recovery, and Observe-Only Drift
All container and host mutations follow a crash-safe asynchronous pipeline:

```mermaid
sequenceDiagram
    participant UI as Browser / BFF
    participant API as hp-api (Outbox Worker)
    participant PG as PostgreSQL 18
    participant Exec as hp-docker-executor

    UI->>API: POST mutation (deploy / backup / TLS / PHP)
    API->>PG: Atomic TX: lock resource + insert operation + outbox_event
    API-->>UI: 202 Accepted (operationId)
    API->>PG: Claim job (FOR UPDATE SKIP LOCKED)
    API->>Exec: Signed IPC request (HMAC-SHA256 / Ed25519 + nonce)
    Exec-->>API: Observed result
    API->>PG: Mark operation succeeded / failed + audit event
    UI->>API: Poll live OperationTimeline
```

- **No blind retries on `unknown` state:** If a connection drops mid-mutation, recovery calls a read-only `getObservedState` check instead of replaying mutating `POST` calls.
- **Observe-only Drift Reconciler:** Out-of-band container modifications are flagged as `drifted` in the UI—the reconciler never autonomously kills or recreates live customer containers.

### 5. Dedicated Network Subnets per Workload
Every site and application stack receives its own isolated Docker networks carved automatically from `172.16.0.0/16` (`/27` for private stack networks, `/28` for edge/site networks), avoiding overlaps with existing Docker networks or host routes (`/proc/net/route`).

- **Edge network:** Connects only the ingress container(s) to Traefik.
- **Private network (`internal: true`):** Connects internal components (for example, app → database) with no default internet route and no cross-**Tenant** reachability.

---

## Where to Read Next

- [Multi-Node & High Availability](multi-node-and-ha.md) — How remote **Node**s, WireGuard, Edge TLS, DNS failover, and HA tiers work.
- [Security Model](security-model.md) — Encryption, IPC signing, container hardening, `nftables`, and `shared` **Node Pool** gates.
- [Local Development](../development/local-development.md) — Monorepo packages and how the services run in development.
