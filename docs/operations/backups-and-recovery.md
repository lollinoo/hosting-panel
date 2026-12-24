# Backups & Recovery

Hosting Panel encrypts managed backups with **Restic**. A customer can also receive independent **age** archives on private cloud storage. Each policy can use up to two destinations.

---

## Key Files to Protect Off-Server

Back up `/etc/hosting-panel` immediately after installation and whenever keys change. Store the copy outside the server:

| File | What breaks if lost |
| :--- | :--- |
| `/etc/hosting-panel/backup.key` | Existing restic backups encrypted with the host backup key cannot be decrypted. |
| `/etc/hosting-panel/secrets-master.key` | Encrypted **Tenant** secrets, TOTP secrets, S3/registry/notification credentials, and per-**Tenant** backup keys cannot be decrypted. |
| `/etc/hosting-panel/{ipc.key,jwt-signing.pem,mariadb-root.key,breakglass-jwt.key}` | Local IPC auth, JWT signing, shared MariaDB root access, and break-glass signing. |
| `/etc/hosting-panel/{api.env,web.env,executor.env}` | Database connection string, BFF session secret, and runtime configuration. |
| `/var/lib/hosting-panel/ingress/acme/acme*.json` | Let's Encrypt account keys and cached certificates (back up, never hand-edit). |

---

## Configuring Backup Targets

Open **Admin Console → Backups** (`/admin/backups`) to register up to two **Backup Target**s per policy:

- **S3-compatible object storage:** Provide endpoint URL, region, bucket, optional prefix, and access credentials. Required for `warm-failover` and `active-active` **HA Tier** **Workload**s (placed in a separate **Fault Domain**).
- **Local directory (`local`):** Must live under the executor's local root (`/var/lib/hosting-panel/local-repos`, set by `HP_BACKUP_LOCAL_ROOT`). No API caller can pick arbitrary host paths.

### Connecting an existing drive

1. Install the same release on the control plane and every backup worker. Cloud jobs require Docker Engine API 1.48 or later. The executor mounts the pinned rclone image in the backup job. Bootstrap installs the verified Linux amd64 age executable and prepares the private staging directory. Reserve space for a full local encrypted capture on each worker.
2. Open **Admin → Backups → Destinations → Connect storage** and choose the provider. For Google Drive, OneDrive or Dropbox, register an OAuth application in the provider console for this installation. Use the exact HTTPS callback URL displayed by the panel, ending in `/api/cloud-backups/callback`. Save its client ID and secret for the corresponding provider. Keep that ID stable when rotating its secret. For a shared Google Drive, enter the shared drive ID when connecting.
3. For WebDAV or Nextcloud use the HTTPS WebDAV endpoint, username and an app password. For SFTP use the host, port, account, password and the SSH server public key verified through a trusted channel. Before connecting a private NAS, the administrator must enter the endpoint in Details, choose **Manage private access** and allow its exact protocol, host and port. Revoking the approval stops new connections to that private endpoint.
4. An administrator can connect shared destinations. A customer owner can connect private ones under **Account**. Start OAuth from the main panel address. Complete consent in the same browser session within ten minutes. The worker must be able to write, read and remove its encrypted test file. A provider that cannot report free space shows no capacity estimate.
5. Assign the destination in the site or application backup settings. A mandatory hosting destination in the default site policy occupies one of the two slots. Panel recovery uses administrator destinations. Warm failover still needs S3. Run a manual backup and confirm a successful remote copy before relying on its schedule.

The panel writes under the chosen folder in `HostingPanel/<opaque destination ID>/`. Leave these objects in place. Use **Reconnect** beside the destination to renew access with the original account. The panel reuses the saved folder. Google Drive connections remember the folder ID, so a renamed folder still resolves to the same data. The OAuth app needs access to the files it created. Disconnecting a private destination removes its reusable credentials and leaves existing files on the drive. Reconnect before using its old copies.

Each destination can inherit the default UTC schedule or use a daily, weekly or monthly calendar in a named time zone. Retention is 1–365 days. The scheduler retries confirmed temporary transfer failures after 5, 15 and 60 minutes. A manual retry advances a waiting attempt. If delivery is uncertain the panel checks the recorded job before taking further action. A pending stage alone cannot be restored. Keep the original worker available until delivery completes.

### Owner-encrypted exports

Use a separate private destination. Generate an age identity on your own device, save a second offline copy of the private key and paste only the public recipient into the panel. Decrypt the challenge locally and enter its verification code. Keep prior keys after rotation. An administrator must enable application exports for the template because archives can contain credentials saved in files or databases.

The drive stores a full site ZIP or application TAR under `archives/`, encrypted with the verified recipient. Only the owner can decrypt it. To recover, decrypt the file locally, keep its original name without the final `.age` and use the original site or application page over HTTPS. Select one managed destination, upload the unchanged archive (maximum 2 GiB both uploaded and expanded, up to 250,000 entries), verify it and confirm the import. The panel needs the original copy record, matching customer and resource, and the same application revision. It prepares a managed backup in isolation. Inspect that backup, then use the normal restore action and its safety copy. A key held only by the owner cannot provide unattended restore or the panel's recovery kit.

### Verify the cloud transport on an isolated test host

With the pinned rclone and Restic images cached in Docker, the following commands test both protocols using disposable local storage and synthetic data. They exercise an encrypted probe, site, application and panel transfers, and panel dump recovery. The WebDAV test trusts a temporary certificate inside its test containers only.

```bash
corepack pnpm run build:tests
node infra/linux/accept-cloud-backups.mjs
node infra/linux/accept-cloud-backups.mjs --webdav
```

### Preparing a Local Backup Directory

`hp-docker-executor` runs with `RestrictSUIDSGID=yes` and verifies ownership, setgid bits, symlinks (`O_NOFOLLOW`), and free space before every backup job. If you mount an external disk or create a subfolder under `/var/lib/hosting-panel/local-repos`, ensure it has `hp-executor` ownership and the `2770` setgid mode:

```bash
sudo chown hp-executor:hp-executor /var/lib/hosting-panel/local-repos/<subdir>
sudo chmod 2770 /var/lib/hosting-panel/local-repos/<subdir>
```

---

## Site vs. Application Stack vs. Panel Backups

The table describes the defaults. An application can stay online during a manual or scheduled copy when its template explicitly enables [live file and MariaDB backups](live-application-backups.md) for all volumes. A restore and its safety copy always require a stopped application.

| Scope | What is backed up | Default rules |
| :--- | :--- | :--- |
| **WordPress site** | Site files + MariaDB database dump | Live site backups, restore, and `.zip` download available to **Tenant**s and admins. |
| **Application stack** | All persistent data volumes of that application in one consistent snapshot | Application containers must be **stopped** during backup and restore. Restore always takes a verified safety backup first. Linked databases are backed up separately on their own page. |
| **Control Plane (Panel)** | PostgreSQL 18 panel database (`pg_dump`) | The scheduler queues this copy after the nightly site backup run. `hp-restore-panel` uses it for disaster recovery. |

### Check the panel copy before maintenance

1. Open **Admin Console → Backups → Schedule and retention → Edit rules**. Under **Panel copy**, check that at least one selected destination is enabled. The site schedule sets the start of the nightly run. **Back up** on a site row saves only that site. There is no manual panel backup action.
2. While signed in as a server administrator, open `/api/admin/backups` on the same panel and check `data.lastPanelBackup`. Confirm that `status` is `succeeded` and that `at` is recent enough for your recovery needs. A null result means no completed run is recorded.
3. The current policy can differ from the destinations used last night. To confirm the most recent successful panel copy recorded for each destination, run this read-only query against the panel database.

```sql
SELECT DISTINCT ON (t.id) t.name, t.kind, c.finished_at
FROM panel_backup_copies c
JOIN backup_targets t ON t.id = c.target_id
WHERE c.status = 'succeeded'
ORDER BY t.id, c.finished_at DESC NULLS LAST;
```

Check that the intended bucket or disk is still accessible. If the copy is missing or too old, correct the destination settings and wait for the next successful nightly run before maintenance.

---

## Disaster Recovery: Restoring the Panel on a New Server

If the **Control Plane** server is permanently lost:

1. **Power off the old server** (if still reachable) to prevent split-brain writes.
2. **Install the same or newer panel version** on the new server with [`install.sh`](../getting-started/installation.md#1-download-verify-and-install). Do not create any sites or applications yet.
3. **Restore `/etc/hosting-panel/backup.key`** (`0440 root:hp-executor`) from your offline vault or the encrypted recovery kit below. The CLI installs the secrets master key from the fetched panel copy.
4. **Run `hp-restore-panel`:**

From an **S3 bucket** (provide S3 credentials via `HP_S3_ACCESS_KEY_ID` / `HP_S3_SECRET_ACCESS_KEY` or the interactive prompt—never as CLI flags):

```bash
sudo hp-restore-panel \
  --endpoint https://s3.example.com \
  --region eu-central-1 \
  --bucket my-panel-backups \
  --prefix panel
```

Or from a **mounted old disk's local repository** (read-only against the mounted disk; folder path is `<root>/<targetId>/panel`):

```bash
sudo hp-restore-panel \
  --local-repo /mnt/old/local-repos/bkt_0123456789abcdef0123456789abcdef/panel
```

`hp-restore-panel` shows the snapshot timestamp and asks for confirmation (`--yes` for non-interactive runs). Re-running after fixing an error is safe.

### Cloud recovery kit

In **Admin → Backups → Lost server**, download the encrypted kit with a unique random password and an unused authenticator code. Save the kit offline and the password separately. Replace your copy after changing the panel backup key or cloud destinations. Keep older kits while you retain backups made with the old key.

The age file holds the panel backup key and cloud location templates for the active panel policy. It excludes cloud passwords, tokens and customer archive identities. You still need access to the original storage account and a successful panel snapshot. That snapshot contains the secrets master key and the managed organization key catalog. New and rotated managed keys prompt an additional panel backup at the next scheduler pass. The coverage indicator stays pending until every usable panel destination has a successful copy covering that revision. Review the destination tests as well. The scheduler checks enabled cloud destinations in turn when their last test is over six hours old. A successful test alone does not establish that a snapshot can be restored.

On a freshly installed server, use a root shell and a private directory on tmpfs. The following example selects the first cloud destination. Check the original account, target ID and folder before continuing.

```bash
set -eu
umask 077
work=$(mktemp -d /run/hp-recovery.XXXXXX)
trap 'rm -rf -- "$work"' EXIT
/usr/local/lib/hosting-panel/age -d -o "$work/kit.json" /root/hosting-panel-recovery.json.age
node - "$work" <<'NODE'
const fs = require("node:fs");
const dir = process.argv[2];
const kit = JSON.parse(fs.readFileSync(dir + "/kit.json", "utf8"));
if (kit.version !== 1 || !/^[a-f0-9]{64}$/.test(kit.backupKey)) throw Error("Invalid kit");
fs.writeFileSync(dir + "/backup.key", kit.backupKey);
kit.destinations.forEach((target, i) => {
  fs.writeFileSync(dir + "/target-" + i + ".json", JSON.stringify(target, null, 2));
});
NODE
install -m 0440 -o root -g hp-executor "$work/backup.key" /etc/hosting-panel/backup.key
```

For cloud storage, open the selected target file in a local editor without swap or history. Replace `REAUTHORIZE` with a fresh short-lived OAuth access token for the same provider app and account (Google Drive, OneDrive or Dropbox), or the WebDAV/SFTP password. Never use a refresh token. Preserve the original Drive folder and shared drive IDs, OneDrive drive ID and type, or SSH host key. Independently verify the host and port before enabling `approvedPrivate` on a private destination. An example file for Dropbox follows.

```json
{"kind":"cloud","targetId":"bkt_0123456789abcdef0123456789abcdef","folder":"prod","remote":{"provider":"dropbox","accessToken":"REAUTHORIZE"}}
```

Run the following command from the same root shell. The CLI reads this typed JSON from stdin without needing the old database. It rejects mixed storage options and raw rclone configuration. Confirm the snapshot date at the terminal. Close the shell to remove the temporary files. After login, reconnect revoked grants and retest each destination before resuming writes.

```bash
hp-restore-panel --cloud < "$work/target-0.json"
```

### Recover an application after restoring the panel

The panel database restores backup records. On the replacement server, installed applications show as failed and their volumes as missing. Keep public traffic away from the new host until you have verified the restored data. Make the original backup destination accessible and configure a destination for a fresh safety backup.

1. Open the existing application and select **Reinstall**. Wait for deployment to create the empty volumes. A missing volume cannot be restored directly.
2. In **Data and backups**, choose **Restore** on the original copy and type the application name. The panel stops the application, saves its current data and restores the volumes present in both the copy and the installation.
3. Check the restored contents and any database connections. Recover each linked database from its own backup before reopening traffic.

On 23 December 2026 the real Docker check in `infra/linux/accept-app-stack-backups.mjs` removed and recreated two volumes, verified they were fresh, took a safety copy and read the original file after restore and restart. A second installation read the file from the same backup with the source repository unchanged. The API integration test exercised the failed application and missing volume states that `hp-restore-panel` writes. These checks cover application recovery after the database import. A complete panel restore on a separate server remains unverified.

---

## Account and Break-Glass Recovery

Both local recovery CLIs must be run as `root` on the **Control Plane** server. Every invocation is written to the audit log.

### Account Recovery (`hp-accounts`)

```bash
# Reset a user's password (prints a temporary password)
sudo hp-accounts reset-password --email admin@example.com

# Reset a user's 2FA / TOTP secret (prints the new secret and otpauth URI once)
sudo hp-accounts reset-totp --email admin@example.com

# Unlock a locked-out account
sudo hp-accounts unlock --email admin@example.com

# Create an additional Platform Operator
sudo hp-accounts create-admin --email ops@example.com --name "Ops Admin"
```

### Emergency Operations (`hp-break-glass`)

Use `hp-break-glass` only when normal UI recovery is unavailable:

```bash
# Settle and unlock an operation stuck in an active lock (also cleans up leftover panel dumps)
sudo hp-break-glass unlock --operation-id <operation-id> --reason "Executor crashed during backup"

# Issue a short-lived emergency Bearer JWT (max TTL 300s) for an administrator
sudo hp-break-glass emergency-token \
  --email admin@example.com \
  --reason "Emergency API recovery" \
  --ttl 300
```
