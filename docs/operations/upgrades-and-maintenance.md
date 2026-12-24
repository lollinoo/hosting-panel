# Upgrades & Maintenance

Keep Control Plane and Worker **Node**s up to date safely without interrupting customer sites or applications.

---

## Upgrading the Panel

`hp-update` upgrades both single-node Control Plane servers and Worker **Node**s automatically (it detects `/etc/hosting-panel/worker-mode` and updates only `hp-docker-executor` and `hp-host-agent` on workers).

It never touches `docker.service`, running customer containers, or the ingress proxy unless a release requires an explicit config refresh. If health checks fail after switching to the new release, `hp-update` automatically rolls back the release symlink and Node.js runtime.

### From the Admin Console
Open **Admin Console → Updates** (`/admin/updates`) to check for releases and trigger `hp-panel-update`, OS package refresh (`hp-os-refresh`), or OS upgrades (`hp-os-upgrade`).

**Check for a new version** only reads the latest release. When a newer version is available, choose **Update the panel** and confirm. If GitHub cannot show the server a release, the check is inconclusive. A private repository can return 404 even when a release exists.

### Private GitHub releases

Versions 0.28.0 and 0.29.0 check and download anonymously. To upgrade one of these installations, sign in to [GitHub Releases](https://github.com/lollinoo/hosting-panel/releases), download the Linux archive and its matching `.sha256` file, then copy both into the same private directory on the server. For the upgrade from 0.28.0 to 0.29.0, run the following from that directory.

```bash
sudo hp-update --archive "$PWD/hosting-panel-0.29.0-linux-x64.tar.gz" --dry-run
sudo hp-update --archive "$PWD/hosting-panel-0.29.0-linux-x64.tar.gz"
```

Use the same archive procedure once to install a release containing [#670](https://github.com/lollinoo/hosting-panel/pull/670). That release can authenticate both the console check and the update job. Create a fine-grained GitHub token restricted to `lollinoo/hosting-panel` with [Contents read access](https://docs.github.com/en/rest/releases/releases#get-the-latest-release). This permission also allows reading repository source. Use it only on trusted servers.

On the Control Plane server, run the following in Bash and paste the token at the hidden prompt. Use the same steps to rotate it.

```bash
sudo -v && (
  set +x
  IFS= read -rs -p 'GitHub release token: ' token
  printf '\n'
  [[ -n "$token" ]] && printf '%s\n' "$token" |
    sudo install -o root -g hp-api -m 0440 /dev/stdin /etc/hosting-panel/release.token
)
```

Check again from **Updates**. The API and `hp-update` read the file on each request. No restart is required. Without the file they use public access. If the check fails, verify file permissions, token expiry, repository access and connectivity to GitHub. The local `--archive` option works independently of the token.

### From the CLI

```bash
# Upgrade to the latest GitHub release
sudo hp-update

# Upgrade to a specific release version
sudo hp-update --version 0.26.0

# Upgrade from a verified local release archive (.sha256 must sit next to it)
sudo hp-update --archive /root/hosting-panel-0.26.0-linux-x64.tar.gz

# Preview the upgrade plan without making changes
sudo hp-update --dry-run
```

### Downgrading

```bash
# Downgrade to an earlier release
sudo hp-update --version <older-version> --allow-downgrade
```

If your server uses features that did not exist in the target release (for example, manual TLS certificates, multi-target backups, application stacks, scheduled tasks, or notifications), `hp-update` refuses the downgrade with exit code `8`. Wait for any in-flight operations (such as component recreations) to finish before downgrading. Only pass `--allow-feature-loss` if you explicitly accept that newer feature data will stay unreachable until you upgrade again (and password-protected application addresses would be served without Basic Auth).

### `hp-update` Exit Codes

| Code | Meaning |
| :---: | :--- |
| `0` | Upgrade succeeded (or server is already on the target version). |
| `1` | A step failed or another update is already running. |
| `2` | Invalid arguments, archive mismatch, or downgrade refused without `--allow-downgrade`. |
| `4` | SHA-256 checksum verification failed (release archive or Node.js binary). |
| `6` | New release failed health checks—**automatically rolled back** to the previous version. |
| `7` | Both the new release and automatic rollback failed health checks—inspect service logs immediately. |
| `8` | Downgrade refused because the target release lacks a feature currently in use. |

---

## Firewall Management

On servers where the panel manages the firewall (`/etc/nftables.d/hosting-panel.nft`), use **Admin Console → Firewall** (`/admin/firewall`) to open TCP ports or manage IPv4/IPv6 blocklists.

If you decide to switch to an externally managed firewall later:

```bash
sudo rm -f /etc/nftables.d/hosting-panel.nft
# Remove its include line from /etc/nftables.conf, then delete the panel table:
sudo nft delete table inet hp_dedicated_filter
```

---

## Restarting Panel Services

From the Admin Console, restart individual panel services via **Health** or **Logs** (backed by fixed `hp-unit-restart@<service>` systemd path units).

From SSH on the server:

```bash
# Control Plane services
sudo systemctl restart hp-host-agent hp-docker-executor hp-api hp-web

# Worker Node services
sudo systemctl restart hp-host-agent hp-docker-executor
```

Restarting Control Plane services does not stop running customer sites or application containers (`CP-01`).

---

## Decommissioning a Worker Node

1. **Drain** the **Node** in **Admin Console → Server → `<Node>`** so no new **Workload**s are placed on it.
2. **Move or remove** all sites and applications running on the **Node**.
3. Remove the **Node** from the Admin Console, or run the decommission helper directly on the worker:

```bash
# Preview what will be stopped and removed
sudo hp-decommission-worker --dry-run

# Stop worker daemons, tear down hp-wg0, and remove enrollment/WireGuard identity files
sudo hp-decommission-worker
```

`hp-decommission-worker` refuses to run on a Control Plane host (it requires `/etc/hosting-panel/worker-mode`) and never deletes `/var/lib/hosting-panel` user data or `/opt/hosting-panel` binaries.
