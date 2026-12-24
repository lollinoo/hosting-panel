# Troubleshooting

Fast checks for the most common operational issues on Control Plane and Worker **Node**s.

---

## 1. Check Service Health First

On a **Control Plane** server:

```bash
# Check API liveness & readiness
curl -fsS http://127.0.0.1:4000/health/live
curl -fsS http://127.0.0.1:4000/health/ready

# Check systemd units
sudo systemctl status hp-host-agent hp-docker-executor hp-api hp-web --no-pager

# Read recent logs for a unit
sudo journalctl -u hp-api -n 100 --no-pager
sudo journalctl -u hp-docker-executor -n 100 --no-pager
```

On a **Worker / Edge / Data Node**:

```bash
sudo systemctl status hp-host-agent hp-docker-executor --no-pager
sudo journalctl -u hp-docker-executor -u hp-host-agent -n 100 --no-pager
```

---

## 2. Operation Stuck in Running or Unknown State

1. Check **Admin Console → Health** (`/admin/health`) to confirm `hp-docker-executor` and `hp-host-agent` are online and sending heartbeats.
2. Wait for the Control Plane's read-only recovery pass (`getObservedState`) to reconcile interrupted operations—it never blindly replays mutating `POST` calls.
3. If an operation remains permanently locked after a hard crash and you verified no job container is still running on the **Node**, settle the lock with [`hp-break-glass unlock`](backups-and-recovery.md#emergency-operations-hp-break-glass).

---

## 3. HTTPS / Let's Encrypt Certificate Not Issuing

- **Verify DNS:** Confirm the domain's `A` / `AAAA` records resolve to your server (or healthy **Edge Node**s) from the public internet.
- HTTP-01 requires public port `80`. For DNS-01, connect a supported provider under **Certificates** or [publish a TXT record manually for a site address](../user-guide/admin-guide.md#manual-dns-01-for-a-site-address).
- If manual verification is waiting, check the exact TXT name and value, including any zone suffix your DNS editor adds. Retry after propagation. If the order has ended, check the saved certificates before requesting another one.
- **Check ACME staging vs. production:** Servers installed with `--acme-staging` issue untrusted staging certificates intentionally.
- **Manual PEM certificates:** Confirm the uploaded file is valid PEM (full chain + matching private key). PKCS#12/PFX files are not supported.
- **Unhealthy stack component:** An application address whose component has not finished its first health check stays published; once unhealthy, inspect component logs in **Logs**.

---

## 4. Worker Node Offline or WireGuard Mesh Degraded

- **Control tunnel offline:** Verify the worker can reach `https://<panel-hostname>` on TCP `443` (`curl -fsS https://<panel-hostname>/v1/nodes/bootstrap-script >/dev/null`).
- **Private/staging Control Plane TLS:** Verify `/etc/hosting-panel/cp-tls-ca.pem` exists on the worker and `NODE_EXTRA_CA_CERTS=/etc/hosting-panel/cp-tls-ca.pem` is set in `/etc/hosting-panel/node.env`.
- **WireGuard mesh warning (node online over HTTPS, east-west traffic blocked):** Open UDP `51820` (or your custom `--wg-port`) between **Cluster** **Node**s in your cloud provider's external firewall, then inspect `sudo wg show hp-wg0`.

---

## 5. Outgoing Email or Notifications Not Delivered

- **Email relay (`hp_mail_relay`):** Open **Admin Console → Email** (`/admin/mail`), verify SMTP host, port (`587`), credentials, and run **Send test email**. Check the relay queue and logs in **Admin Console → Logs**.
- **Webhook notifications:** Confirm the endpoint uses `https://`, resolves to a public non-local IP address, does not redirect (`3xx` responses are rejected), and validates `X-Hosting-Panel-Signature`.
- **Telegram notifications:** Verify bot token and chat ID in **Notifications** (`/admin/notifications` or `/account/notifications`), and run a channel test.

---

## 6. Local Backup Target Refused (`local_target_unsafe`)

If a local backup target fails validation:

- Ensure the folder is inside `/var/lib/hosting-panel/local-repos` with no symlinks in the path.
- Fix ownership and setgid permissions (`2770`):
  ```bash
  sudo chown hp-executor:hp-executor /var/lib/hosting-panel/local-repos/<subdir>
  sudo chmod 2770 /var/lib/hosting-panel/local-repos/<subdir>
  ```
- Verify sufficient free disk space on the mounted filesystem.

---

## 7. `409 SHARED_MODE_GATED` When Adding a Node to a Shared Pool

A **Node** can join a `shared` **Node Pool** only after passing all five automated `shared-readiness` checks run by `hp-host-agent`. Inspect the failing gate in **Admin Console → Server → Node pools** and confirm:

1. Docker data-root (`/var/lib/docker` or `HP_DOCKER_DATA_ROOT`) sits on XFS with `pquota`/`prjquota` or ZFS with `refquota`.
2. cgroup v2 is active.
3. Docker `userns-remap` and the `nftables` baseline are active.
4. Network isolation and catalog-only policies are satisfied.
