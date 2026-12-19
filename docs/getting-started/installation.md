# Installation Guide

Install Hosting Panel on a fresh Linux server as an all-in-one single-**Node** deployment. You can add remote Worker, Edge, and Data **Node**s later without reinstalling (see [Multi-Node Setup](multi-node-setup.md)).

---

## Requirements

- **OS & architecture:** Ubuntu `24.04` / `26.04` or Debian `12` / `13` (`x86_64`)
- **Memory:** Minimum **2 GB RAM** (the installer warns below ~1.8 GB)
- **Network:** Public IPv4 address, SSH on port `22` (or pass `--skip-firewall` if you use a custom SSH port and manage your own firewall), ports `80` and `443` open for HTTPS
- **Clean host:** The installer installs Node.js 26, PostgreSQL 18 (PGDG), Docker CE (>= 28), Traefik v3.7, and `nftables`

---

## 1. Download, Verify, and Install

Keep the release archive and `.sha256` file in a root-only directory such as `/root`—never in `/tmp` or a world-writable folder.

```bash
V=0.26.0
cd /root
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

The installer prompts interactively for the initial administrator password (hidden, typed twice, minimum 12 characters).

> **Unattended installs:** Pass the password through the `HP_ADMIN_PASSWORD` environment variable instead of command-line arguments so it never appears in shell history or `ps`.

---

## 2. Common Installer Flags

| Flag | Purpose |
| :--- | :--- |
| `--hostname <fqdn>` | Public hostname of the panel (required). |
| `--admin-email <email>` | Email of the initial **Platform Operator** (required). |
| `--admin-name "<name>"` | Display name of the initial administrator (required). |
| `--acme-email <email>` | Contact email for Let's Encrypt (defaults to `--admin-email`). Must be a real domain. |
| `--ipv4 <addr>` | Explicit public IPv4 address. Once recorded, only passing `--ipv4` changes it. |
| `--ipv6 <addr\|none>` | Explicit public IPv6 address (never auto-detected). Pass `none` to clear it. |
| `--version <v>` / `--archive <path>` | Release version to download from GitHub, or local `.tar.gz` archive (with `.sha256` alongside it). |
| `--acme-staging` | Use Let's Encrypt Staging CA (for test servers; certificates are not trusted by browsers). |
| `--skip-firewall` | Skip installing the panel `nftables` ruleset when you manage the firewall externally. |
| `--dry-run` | Print the installation plan without changing the system (needs neither root nor network). |

### Exit Codes

| Code | Meaning |
| :---: | :--- |
| `0` | Installation succeeded. |
| `1` | A step failed—fix the reported cause and re-run (every step is idempotent). |
| `2` | Invalid arguments, archive mismatch, or release version differs from an already installed version. |
| `3` | Unsupported OS/architecture, missing `docker-ce` / `postgresql-18`, or Docker older than 28. |
| `4` | SHA-256 checksum verification failed. |
| `5` | Health check timed out after starting services. |
| `6` | `docker0` interface has no IPv4 address. |
| `7` | SSH is not listening on port 22 (re-run with `--skip-firewall` and manage firewall rules manually). |

> **Already installed servers:** `install.sh` is for fresh installs or idempotent repair of the **same** version. To change versions, use [`hp-update`](../operations/upgrades-and-maintenance.md#upgrading-the-panel).

---

## 3. Post-Install Checklist (Do Immediately)

1. **Point DNS:** Create an `A` record for `<hostname>` pointing to the server's public IPv4 (and an `AAAA` record if you passed `--ipv6`). Until DNS propagates, the panel serves a self-signed certificate on `https://<server-ip>`; once DNS resolves, Traefik automatically obtains a Let's Encrypt certificate for `https://<hostname>`.
2. **Save the 2FA (TOTP) secret:** Step 11 prints the administrator's TOTP secret and `otpauth://` URI **once**. Add it to your authenticator app immediately—2FA is mandatory for administrators.
3. **Back up `/etc/hosting-panel` off-server:** Copy these files to a secure offline vault immediately:
   - `backup.key` — encrypts restic backups (without it, backups cannot be decrypted)
   - `secrets-master.key` — encrypts stored panel and **Tenant** secrets
   - `ipc.key`, `jwt-signing.pem`, `mariadb-root.key`, `breakglass-jwt.key`
   - `api.env`, `web.env`, `executor.env` (`0400 root:root`)
4. **Verify health endpoints:**
   ```bash
   curl -fsS http://127.0.0.1:4000/health/live
   curl -fsS http://127.0.0.1:4000/health/ready
   ```

---

## Next Steps

- Learn the Admin and Customer consoles in [Roles & Consoles](../user-guide/roles-and-consoles.md) and the [Admin Guide](../user-guide/admin-guide.md).
- Configure an off-server **Backup Target** in [Backups & Recovery](../operations/backups-and-recovery.md).
- Scale out to multiple servers in [Multi-Node Setup](multi-node-setup.md).
