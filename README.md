# Hosting Panel (`hosting-panel`)

Multi-tenant, Docker-native hosting platform for running WordPress sites, multi-service application stacks, and high-availability workloads across one Linux server or a multi-node cluster.

> **Language & terminology:** All documentation uses the domain terms defined in [`GLOSSARY.md`](GLOSSARY.md). The web interface supports English and Italian.

---

## Why Hosting Panel

- **Data Plane independence (`CP-01`):** Stopping or upgrading the Control Plane never interrupts running customer websites or applications.
- **Strict privilege separation:** The web UI, API, and Traefik reverse proxy never access `/var/run/docker.sock`. Only the isolated `hp-docker-executor` daemon talks to Docker.
- **Single-VPS simple, multi-node ready:** Start on a single Linux server and scale out by enrolling remote Worker, Edge, and Data **Node**s over an outbound encrypted tunnel and WireGuard mesh—no Kubernetes or Docker Swarm required.
- **Two clear consoles:** Separate **Admin Console** (`/admin/*`) for **Platform Operator**s and **Customer Console** (`/apps`, `/sites/*`) for **Tenant**s.

---

## Quick Start

### Install on a Linux Server

Requires **Ubuntu 24.04 / 26.04** or **Debian 12 / 13** (`x86_64`) with at least **2 GB RAM**.

```bash
V=0.27.0
curl -fsSLO https://github.com/lollinoo/hosting-panel/releases/download/v$V/hosting-panel-$V-linux-x64.tar.gz
curl -fsSLO https://github.com/lollinoo/hosting-panel/releases/download/v$V/hosting-panel-$V-linux-x64.tar.gz.sha256
sha256sum -c hosting-panel-$V-linux-x64.tar.gz.sha256
tar xzf hosting-panel-$V-linux-x64.tar.gz
sudo bash hosting-panel-$V/infra/linux/install.sh \
  --archive hosting-panel-$V-linux-x64.tar.gz \
  --hostname panel.example.com \
  --admin-email admin@example.com \
  --admin-name "Jane Doe"
```

Upgrade an existing server (automatic health check and rollback on failure):

```bash
sudo hp-update --version 0.27.0
```

See [Installation Guide](docs/getting-started/installation.md) for all flags, DNS, 2FA setup, and key backup steps, and [Upgrades & Maintenance](docs/operations/upgrades-and-maintenance.md) for upgrades and rollbacks.

### Run Locally Without Docker (Development)

Requires **Node.js `>= 26.0.0`** and **Corepack (`pnpm`)**.

```bash
corepack enable
corepack pnpm install
corepack pnpm run build
corepack pnpm run dev:api   # Control Plane API on http://127.0.0.1:4000
corepack pnpm run dev:web   # Web UI on http://127.0.0.1:3000
```

Open `http://127.0.0.1:3000` and sign in with the development demo accounts listed in [Local Development](docs/development/local-development.md#demo-accounts).

---

## What It Includes

| Area | Capabilities |
| :--- | :--- |
| **Workloads** | WordPress sites (PHP 8.3, 8.4, 8.5, WP tools, site import), multi-service application stacks (`HCP-STACK/v1` and `v2`), curated templates, private database links, scheduled tasks |
| **Multi-Node & HA** | Central Control Plane, outbound worker enrollment (SSH wizard or 1-liner), WireGuard mesh, **Node Pool**s (`dedicated` and 5-gate `shared`), **Edge Node**s, centralized ACME broker, live DNS failover (Cloudflare, Hetzner, OVH), `single` / `warm-failover` / `active-active` HA tiers, **Managed Service**s, site move & host drain |
| **Traffic & TLS** | Zero-socket Traefik v3 ingress, automatic Let's Encrypt (HTTP-01 & DNS-01), manual PEM certificate import, per-address redirects, HTTP Basic Auth, compression, and path routing |
| **Files & Databases** | Isolated web file manager, chrooted SFTP (`2222/tcp`), shared MariaDB with phpMyAdmin, standalone MariaDB / PostgreSQL / Valkey templates |
| **Backups & DR** | Encrypted restic backups to S3-compatible storage and/or local disk (up to 2 targets per backup), per-**Tenant** backup keys, full panel disaster recovery (`hp-restore-panel`) |
| **Security & Operations** | `nftables` firewall management, OS & panel updates from UI, write-only `AES-256-GCM` secrets, email relay, alert notifications (Email, Webhook, Telegram), full audit log, admin container terminal |

> **Explicitly disabled capabilities:** Encrypted `.zip.age` backup downloads, public non-HTTP TCP/UDP stack ports, and Git-based builds are not enabled. Shared hosting on a single dedicated server stays blocked (`409 SHARED_MODE_GATED`) unless a **Node** passes all five automated `shared-readiness` isolation gates.

---

## Documentation Map

Start with [`docs/README.md`](docs/README.md) or jump straight to a section:

- **Getting Started**
  - [Installation Guide](docs/getting-started/installation.md) — Single-server production install, DNS, 2FA, key backup
  - [Multi-Node Setup](docs/getting-started/multi-node-setup.md) — Clusters, Fault Domains, Node Pools, and onboarding Worker / Edge / Data nodes
- **Using the Panel**
  - [Roles & Consoles](docs/user-guide/roles-and-consoles.md) — The 4 roles, Admin vs Customer console, support visits
  - [Admin Guide](docs/user-guide/admin-guide.md) — Complete walkthrough of every Admin Console page
  - [Customer Guide](docs/user-guide/customer-guide.md) — Managing WordPress sites, application stacks, domains, files, databases, and backups
- **Architecture**
  - [Architecture Overview](docs/architecture/overview.md) — Control Plane, Split Agents, Data Plane, and async Outbox flow
  - [Multi-Node & High Availability](docs/architecture/multi-node-and-ha.md) — WireGuard mesh, outbound tunnel, Edge TLS, DNS failover, HA tiers, and Fencing Epoch
  - [Security Model](docs/architecture/security-model.md) — Trust boundaries, IPC auth, secrets, container hardening, and Node Pool isolation
- **Operations**
  - [Upgrades & Maintenance](docs/operations/upgrades-and-maintenance.md) — Safe upgrades, rollbacks, worker decommissioning, OS & firewall updates
  - [Backups & Recovery](docs/operations/backups-and-recovery.md) — Backup targets, disaster recovery (`hp-restore-panel`), account & break-glass CLI
  - [Troubleshooting](docs/operations/troubleshooting.md) — Fast diagnosis for health checks, stuck operations, TLS, mail, notifications, and tunnels
- **Development & Reference**
  - [Local Development](docs/development/local-development.md) — Monorepo layout, dev modes, demo accounts, and test commands
  - [Domain Glossary](GLOSSARY.md) — Canonical platform terminology
  - [OpenAPI 3.1 Specification](docs/api/openapi.yaml) — Complete HTTP API contract
  - [Changelog](CHANGELOG.md) — Release history
