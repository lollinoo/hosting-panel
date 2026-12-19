# Multi-Node Setup

Scale Hosting Panel beyond one server by organizing **Node**s into **Cluster**s, **Fault Domain**s, and **Node Pool**s. Remote **Node**s run only the lightweight **Data Plane** daemons (`hp-docker-executor` and `hp-host-agent`) and connect **outbound** to the central **Control Plane**—no public Docker or IPC ports are ever opened.

See [Multi-Node & High Availability](../architecture/multi-node-and-ha.md) for how tunnels, WireGuard mesh, and failover work under the hood.

---

## 1. Understand Node Roles

Every **Node** carries one or more roles:

| Role | What runs on the Node |
| :--- | :--- |
| `control-plane` | `hp-web`, `hp-api`, and PostgreSQL 18 (central management). |
| `worker` | `hp-docker-executor` and `hp-host-agent` running customer **Workload**s (sites and application stacks). |
| `edge` | Public Traefik ingress terminating client TLS and forwarding traffic over WireGuard to healthy **Replica**s (opens TCP `80` and `443`). |
| `data` | Dedicated stateful **Managed Service**s (`postgres-ha`, `mariadb-ha`, `s3-ha`, `valkey-ha`). |

A single-server installation is simply a 1-**Node** **Cluster** carrying all four roles locally.

---

## 2. Create Clusters, Fault Domains, and Node Pools

Open **Admin Console → Server** (`/admin/hosts`):

1. **Clusters & fault domains tab:**
   - Create a **Cluster** (or use the default cluster created on install).
   - Define **Fault Domain**s representing independent failure boundaries (for example, `provider-a` and `provider-b`, or two separate datacenters).
2. **Node pools tab:**
   - Create a **Node Pool** with either:
     - **`dedicated`** — assigned exclusively to one **Tenant**.
     - **`shared`** — hosts multiple **Tenant**s on the same **Node**s. A **Node** can join a `shared` pool only after `hp-host-agent` confirms all five isolation gates (see [Security Model — Node Pool Isolation](../architecture/security-model.md#5-node-pool-isolation-dedicated-vs-shared)).
   - Grant **Pool Allocation**s to **Tenant**s to set CPU, RAM, disk, and workload caps.

---

## 3. Onboard a Remote Node

Open **Admin Console → Server → Onboarding** tab. Two provisioning modes are available:

### Option A: Automated SSH Provisioning Wizard (Recommended)

Use this when the **Control Plane** can reach the remote server's SSH port (public IP or private RFC1918 VPN; loopback and cloud metadata addresses are blocked).

1. Select the target **Cluster**, **Fault Domain**, **Node Pool**, **Node** roles (`worker`, `edge`, `data`), and network exposure mode:
   - `public-direct` — Node has a directly reachable public IPv4.
   - `nat-outbound` — Node sits behind NAT or a restrictive firewall with outbound internet only.
   - `nat-port-forwarded` — Node sits behind NAT with a forwarded public IPv4 and WireGuard UDP port.
2. Enter the remote SSH host, port, username (`root` or sudo-enabled user), and temporary credentials (password or private key). Credentials live strictly in RAM during the session and are never stored in PostgreSQL or logs.
3. Run the **Pre-flight check** and confirm the remote server's **SHA-256 SSH host-key fingerprint** (mandatory TOFU verification).
4. Start provisioning. The wizard executes a 7-step idempotent bootstrap (`bootstrap-worker.sh`) with live progress: installs Docker CE, `wireguard-tools`, `nftables`, Node.js, and the exact verified release archive; enrolls the **Node** with a single-use token; configures `hp-wg0` WireGuard; and starts `hp-docker-executor` and `hp-host-agent`.

### Option B: Outbound 1-Liner Fallback (Behind NAT / Firewall)

Use this when the **Control Plane** cannot initiate SSH to the new server.

1. In the **Onboarding** tab, choose the roles, **Cluster**, and exposure mode, then generate a **single-use enrollment token**.
2. Copy the generated `curl ... | sudo bash` command and run it on the target Linux server (Ubuntu 24.04/26.04 or Debian 12/13, `x86_64`).
3. If the **Control Plane** uses a staging or private CA certificate, the generated command includes the pinned CA certificate (`--ca-cert`) and its SHA-256 fingerprint (`--ca-sha256`)—TLS verification is never disabled.

Manual invocation of the underlying script looks like:

```bash
sudo bash bootstrap-worker.sh \
  --control-plane-url https://panel.example.com \
  --token "<single-use-token>" \
  --roles worker \
  --network-exposure public-direct
```

---

## 4. Network Ports for Worker & Edge Nodes

| Port / Protocol | Direction | Required on | Purpose |
| :--- | :--- | :--- | :--- |
| `443/tcp` | Outbound to **Control Plane** | All remote **Node**s | Enrollment (`/v1/nodes/enroll`) and persistent SSE/Ed25519 control tunnel. |
| `51820/udp` (configurable) | Peer-to-peer between **Node**s | All **Cluster** **Node**s | Encrypted WireGuard mesh (`hp-wg0`) for east-west and Edge-to-Worker traffic. |
| `80/tcp`, `443/tcp` | Inbound from Internet | `edge` **Node**s only | Public HTTP/HTTPS ingress and centralized ACME HTTP-01 forwarding. |
| SSH port (auto-detected) | Inbound for operators | All **Node**s | Preserved automatically by `bootstrap-worker.sh`'s role-aware `nftables` ruleset. |

> **Non-blocking WireGuard setup:** If an external cloud firewall initially blocks UDP `51820`, the **Node** still comes online immediately over HTTPS (`443/tcp`) and the panel flags the WireGuard mesh warning until UDP `51820` is opened.

---

## 5. Moving Workloads, Draining, and Removing a Node

From **Admin Console → Server → `<Node>`** (`/admin/hosts/<hostId>`):

- **Drain a Node:** Prevents new scheduling onto the **Node** and lets you migrate existing sites cleanly to another healthy **Node**.
- **Move a site:** Migrates a WordPress site's files, database, and route to a destination **Node** in the same **Cluster**.
- **Delete / Decommission a Node:** Once empty, remove the **Node** from the panel (or run `sudo hp-decommission-worker` directly on the worker—see [Decommissioning a Worker Node](../operations/upgrades-and-maintenance.md#decommissioning-a-worker-node)).
