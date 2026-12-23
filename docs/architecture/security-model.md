# Security Model

Hosting Panel enforces defense-in-depth at every boundary: OS privileges, IPC transport, secret storage, container runtime, network firewall, and multi-tenant **Node Pool** admission.

---

## 1. Privilege & Process Boundaries

| Boundary | Guarantee |
| :--- | :--- |
| **No Docker socket in Web, API, or Traefik** | `hp-web`, `hp-api`, and `hp_ingress_proxy` run with `InaccessiblePaths=/var/run/docker.sock`. Only `hp-docker-executor` accesses Docker. |
| **No arbitrary subprocesses in API** | `apps/api` never spawns external binaries except `/usr/lib/postgresql/18/bin/pg_dump` via `execFile` (static path, no shell) for panel backups. Dual-mode worker SSH provisioning uses pure-JS `ssh2` with RAM-only credentials, mandatory TOFU SHA-256 host-key check, and SSRF IP blocking. |
| **Zero-shell Host Agent** | `hp-host-agent` runs only a closed allowlist of static absolute paths (`nft`, `uname`, `df`, `systemctl`, `journalctl`, `apt-get`, `wg`) with `shell: false` and closed argument lists. Privileged root jobs (`hp-panel-update`, `hp-os-refresh`, `hp-os-upgrade`, `hp-unit-restart@`, `hp-worker-decommission`) run only via fixed `systemd` `.path` units triggered by empty marker files in `/run/hosting-panel/host-jobs`. |
| **Signed, anti-replay IPC** | Local IPC uses `0660` Unix Domain Sockets (group `hp-ipc`, zero TCP ports). Remote IPC uses outbound HTTPS SSE + replies. Every request carries an `HMAC-SHA256` or `Ed25519` signature, a `±30s` timestamp window, and a `60s` anti-replay nonce cache. |

---

## 2. Secrets & Credential Handling

- **Write-only `AES-256-GCM` encryption at rest:** Tenant secrets, backup credentials, registry tokens, notification secrets (webhook URLs, signing keys, Telegram tokens), and TOTP secrets are encrypted with `/etc/hosting-panel/secrets-master.key` using tenant-bound AAD (`organizationId:siteId:secretKey`).
- **Zero secret leakage:** Plaintext secrets, ciphertexts, PEM private keys, password verifiers (`$apr1$`), Docker container/volume IDs, and host filesystem paths are stripped and blocked from public API DTOs, `StackRevision` specs, `outbox_events`, audit rows, and logs.
- **Just-in-time delivery to containers:** Secrets are resolved in memory during execution and mounted read-only (`:ro`) into `/run/secrets/<KEY>` inside `0700` host directories (plus `<KEY>_FILE`). The sole `Config.Env` exception is an `HCP-STACK/v2` environment secret written directly by `hp-docker-executor` to that component's own container and masked from logs.
- **No secret storage for SSH provisioning:** SSH passwords, private keys, passphrases, and sudo passwords used in the worker onboarding wizard stay strictly in RAM for the duration of the request and are never persisted.

---

## 3. Container & Template Hardening

Every customer container created by `hp-docker-executor` enforces strict runtime defaults:

- **Hardened container spec:** `CapDrop: ["ALL"]`, `no-new-privileges`, `PidsLimit`, memory and CPU caps (executor hard ceiling: `64 GiB` RAM, `64,000` milli-CPU), and forbidden host port bindings.
- **Digest-pinned catalog templates:** Only server administrators can create or publish templates. `HCP-STACK` templates require `@sha256:` image digests, allow only validated keys and closed run profiles (`strict` or `standard`), reject `privileged`, host paths, `docker.sock`, custom capabilities, and shell `argv[0]` commands.
- **Backup & file-manager isolation:**
  - Application backups stop the stack by default. [Opt-in live copies](adr-0038-live-backups.md) mount plain files and MariaDB sources read-only. Only fresh database staging accepts writes. Restores always require a stopped stack, a verified safety copy and one application volume per restore container.
  - Admin volume file managers require all stack containers to be stopped and mount only the single target volume at `/files` with zero capabilities.
  - Local backup targets are guarded with per-segment `O_NOFOLLOW`, `realpath`/`dev`/`ino` checks, mandatory setgid (`2770 hp-executor:hp-executor`), and free-space verification.

---

## 4. Network & Outbound Protections

- **Baseline `nftables` (`hp_dedicated_filter`):** Default-drop inbound policy allowing only loopback, established connections, ICMP/DHCPv6, SSH, HTTP (`80`), HTTPS (`443`), and explicit panel-managed ports/blocklists.
- **Cloud metadata protection:** Container bridge traffic (`docker0`, `br-*`) to `169.254.0.0/16` (except DNS port `53`) and `fd00:ec2::254` is unconditionally dropped in the `forward` chain.
- **SSRF guards on outbound HTTP:**
  - User-configured notification webhooks allow `https://` only, resolve DNS before connecting, reject private/loopback/link-local/host IPs, connect directly to the validated IP, disable redirects, and discard response bodies.
  - Live DNS failover adapters communicate strictly over HTTPS with fixed provider API origins (`api.cloudflare.com`, `dns.hetzner.com`, `eu.api.ovh.com`, `ca.api.ovh.com`, `api.us.ovhcloud.com`) with `redirect: "error"`.

---

## 5. Node Pool Isolation (`dedicated` vs. `shared`)

Hosting Panel supports two **Node Pool** isolation policies:

- **`dedicated`:** Each **Node** serves a single **Tenant**. Enabled by default on single-node and multi-node deployments.
- **`shared`:** Multiple **Tenant**s share the same **Node**s. Single-node dedicated installations keep `sharedHostingEnabled: false` (`409 SHARED_MODE_GATED`). A **Node** is admitted into a `shared` **Node Pool** only when `hp-host-agent`'s automated **`shared-readiness` probe** verifies all **5 isolation gates**:

| Gate | Requirement verified by `hp-host-agent` |
| :---: | :--- |
| **1. Hard disk quotas** | Docker data-root backed by **XFS `pquota` / `prjquota`** (standard) or **ZFS `refquota`** (optional). |
| **2. Resource limits** | Linux **cgroup v2** active with CPU, memory, and I/O limit enforcement. |
| **3. User & host hardening** | Docker **`userns-remap`** active alongside the verified `nftables` baseline. |
| **4. Network isolation** | Isolated per-**Workload** / per-**Tenant** Docker networks with zero cross-**Tenant** reachability. |
| **5. Catalog-only policy** | Only approved platform catalog templates may run on `shared` pools (custom Compose imports stay restricted to `dedicated` pools). |
