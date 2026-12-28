# Admin Guide

This guide walks through the **Admin Console** (`/admin/*`) in the exact order of its sidebar navigation.

---

## Health (`/admin/health`)

Your landing page and daily status board.

- Shows the live status of **Node**s, daemons (`hp-docker-executor`, `hp-host-agent`), Traefik ingress, shared MariaDB, mail relay, backup destinations, certificates, and unhealthy **Workload** components.
- Flags active alerts (disk pressure, failed backups, expiring TLS certificates, unreachable **Node**s, WireGuard mesh issues) with direct links to the affected resource.

---

## Hosting

### Server (`/admin/hosts`)

Manage single-node or multi-node infrastructure across four tabs:

1. **Servers:** View every registered **Node**, its roles (`control-plane`, `edge`, `worker`, `data`), CPU/RAM/disk telemetry, WireGuard status, and daemon heartbeats. Open a **Node** (`/admin/hosts/<hostId>`) to drain it, inspect its **Workload**s, move sites to another **Node**, or delete an empty **Node**.
2. **Clusters & fault domains:** Create and manage **Cluster**s and **Fault Domain**s, configure WireGuard mesh parameters, and inspect **Edge Node** routing and live DNS failover status.
3. **Node pools:** Manage `dedicated` and `shared` **Node Pool**s, review each **Node**'s automated 5-gate `shared-readiness` check, and manage **Tenant** **Pool Allocation**s.
4. **Onboarding:** Add remote Worker, Edge, or Data **Node**s via the automated SSH wizard or the outbound 1-liner fallback (see [Multi-Node Setup](../getting-started/multi-node-setup.md)).

### Applications (`/admin/sites`)

Platform-wide view of all WordPress sites and multi-service application stacks across **Tenant**s.

- **Create applications** for any **Tenant** or unassigned to the platform (`/admin/sites/new`).
- **Reassign ownership** between **Tenant**s, retry failed operations, or inspect detailed stack status (`/admin/apps/<stackId>`).
- **Admin-only diagnostics:**
  - **Container terminal** (`/admin/sites/<siteId>/terminal`, `/admin/apps/<stackId>/terminal/<componentKey>`): Open a shell inside an existing site or stack component container (requires a fresh 2FA code; session input/output is never stored, and session access is audited).
  - **Application volume file manager:** Inspect or manage files inside an application stack's volumes while the application is stopped.
  - **Recreate a component** and inspect secret-masked container logs.
  - **HA & placement:** Configure **HA Tier** (`single`, `warm-failover`, `active-active`), warm-failover sync interval (`5`, `15`, `30`, or `60` minutes), and move sites between **Node**s.

### Templates (`/admin/templates`)

Curate the approved catalog of site and application templates available to **Tenant**s. Customers can only deploy from templates you publish—they can never pick arbitrary Docker images or raw Compose files on their own.

- **WordPress / Site templates:** Customize PHP settings, modules, and parameters on versioned site templates, and upgrade existing sites to newer versions.
- **Multi-service application templates (`HCP-STACK/v1` and `v2`):**
  - **Built-in templates:** `wordpress-mariadb`, `http-cache`, `worker-storage`, `mariadb`, `postgresql`, and `valkey`.
  - **Create from editor:** Write or edit versioned template YAML with built-in policy validation (every image must be pinned by `@sha256:` digest; `privileged`, host binds, host ports, and `docker.sock` are rejected).
  - **Create from a single image** (`/admin/templates/apps/new/image`): Guided form that generates a validated single-component `HCP-STACK/v1` template.
  - **Import from Docker Compose** (`/admin/templates/apps/import`): Convert an existing `docker-compose.yml` into a policy-checked draft template, resolving tags to immutable digests.

### Registry logins (`/admin/registry-logins`)

Store credentials (one login per registry host, such as `ghcr.io` or `docker.io`) so `hp-docker-executor` can pull private template images.

- Tokens are encrypted at rest with `AES-256-GCM` and are never returned to the browser, API responses, or logs.
- Use **Test** to verify a login against an image on that registry host.

---

## Traffic and security

### Certificates (`/admin/certificates`)

Manage HTTPS across the entire platform:

- **Automatic Let's Encrypt (HTTP-01):** Enabled by default on public domains once DNS points to the server or **Edge Node**s.
- **Automatic Let's Encrypt (DNS-01):** Configure a DNS provider so Traefik can issue wildcard (`*.example.com`) and non-HTTP-01 certificates.
- **Manual PEM certificates:** Import custom PEM certificate chains and private keys (PKCS#12/PFX is not supported), assign them to domains, and rotate them without downtime.
- **Edge TLS & DNS failover:** On multi-node clusters, inspect centralized ACME broker certificates pushed to **Edge Node**s and configure live DNS failover adapters (Cloudflare, Hetzner, OVH).

#### Manual DNS-01 for a site address

Use this option if you can edit TXT records but your DNS provider has no supported API. Each request covers one address already listed on a managed site. The control plane uses its ACME directory (`HP_ACME_DIRECTORY_URL`, Let's Encrypt production by default). The installer's Traefik staging switch applies separately.

1. Open **Applications → Domains** for the site. In the address menu choose **Certificate… → Manual DNS-01 → Get TXT record**. Opening it again resumes the same pending order until the displayed deadline, up to 24 hours.
2. Add the displayed TXT value alongside any existing values. A DNS editor that appends the zone name needs only the relative name, such as `_acme-challenge.shop` for `shop.example.com` in the `example.com` zone. If the authority already validated the address, skip this step.
3. Choose **Verify and issue**. If the value is still propagating, wait and retry. After issuance or cancellation remove only the TXT value you added.
4. Choose **Review and apply…** and confirm the change. The certificate is also saved under **Imported certificate**. You can apply it later once the address is active.

**Renewal is manual.** Repeat the request and apply the replacement before expiry. Existing provider settings and automatic certificates on other addresses stay unchanged.

### Firewall (`/admin/firewall`)

Manage the server's `nftables` baseline ruleset (`hp_dedicated_filter`) safely through `hp-host-agent`:

- View default open ports (`22`, `80`, `443`, plus `2222` when SFTP is active).
- Open or close additional TCP ports and manage IPv4/IPv6 blocklists (with built-in protection against locking out SSH or loopback traffic).
- Cloud metadata endpoints (`169.254.0.0/16` except DNS port 53, and `fd00:ec2::254`) are always blocked for container traffic.

---

## Services

### Email (`/admin/mail`)

Configure an external SMTP relay (`hp_mail_relay` Postfix container, e.g. port `587` with STARTTLS) for outgoing mail.

- Enables address verification, password-reset emails, alert notifications, and WordPress outgoing mail (via an automatic read-only `mu-plugin` injected into every WordPress site).
- Send a test message and inspect the relay queue status directly from the page.

### Backups (`/admin/backups`)

Configure **Backup Target**s, schedules, and disaster recovery copies:

- **Backup Targets:** Add S3-compatible object storage buckets and/or local server directories under `/var/lib/hosting-panel/local-repos` (see [Backups & Recovery](../operations/backups-and-recovery.md#configuring-backup-targets)).
- **Multi-target policies:** Assign up to **2 targets** per backup for redundancy. If one target fails while the other succeeds, the backup records status `partial`.
- **Per-Tenant keys:** Multi-node deployments store encrypted per-**Tenant** restic keys in the **Control Plane** so any **Node** can restore a **Workload**.
- Under **Schedule and retention → Edit rules → Panel copy**, select the destinations for the **Control Plane** database. The panel copy runs automatically after the nightly site backup run. The manual **Back up** action applies only to the selected site. [Check the latest panel copy and its destination](../operations/backups-and-recovery.md#check-the-panel-copy-before-maintenance) before maintenance.
- **Site & application backups:** Inspect backup history across all **Tenant**s, trigger manual runs, or select per-application target overrides.

### Notifications (`/admin/notifications`)

Receive platform alerts (unhealthy services, failed backups, expiring certificates, unreachable **Node**s) through:

- **Email** (via the configured SMTP relay)
- **Webhook** (HTTPS-only to public DNS hosts, signed with `X-Hosting-Panel-Signature`, no redirects)
- **Telegram** (bot token + chat ID)

All webhook URLs, signing keys, and Telegram tokens are encrypted at rest and never shown back in full.

---

## People and records

### Users (`/admin/users`)

#### Review customer requests

The **Users** badge counts requests waiting for a decision. Open **Requests → ⋮ → Details** and compare the current value, proposed value and reason. A name or sign-in email applies to the account across all its companies. Only owners can request a company rename. Email requests appear after the customer verifies the required mailboxes. The seven-day review period starts at that point, or at submission for names.

- Choose **Approve** and confirm the change. Email approval also requires a fresh authenticator code. Changing an address ends all sessions and invalidates outstanding password reset links.
- Choose **Reject** and enter a reason of up to 500 characters. The customer can read it in **My account**.
- If another administrator has decided, the customer has cancelled, or the request has expired or been superseded, refresh the list. **History** shows closed requests and direct corrections. Values and reasons are removed 90 days after closing. The outcome and dates remain.

The panel automatically notifies active server administrators when a request is ready and customers about their outcomes and direct edits. Active owners receive notice of a company rename. Completed customer email changes trigger notices to both addresses when possible. These messages direct recipients to the signed-in panel for details. Review and direct corrections still work when outgoing mail is unavailable. New mailbox verification requires working mail.

#### Correct details directly

- Under **All**, choose **⋮ → Edit details** on another user to update their name and language. Review and confirm name changes. You can edit disabled accounts without enabling them. Accounts belonging only to removed customers have no edit action.
- Under **Associated companies**, select the active company to rename and confirm the new name. The owner, identifiers, sites, domains, backups and limits stay the same. A direct correction supersedes any open request for that field.
- **Customer email correction** takes effect immediately, even without outgoing mail. Verify the customer’s identity and the new mailbox first. Enter the address twice and a fresh code from your authenticator. The customer will use this address for sign-in and password recovery.
- For your own administrator account, use **My account → Edit details** or **Change email**. Confirm your new email with a fresh authenticator code and the link sent to the new mailbox.
- **Another administrator** must be active. Enter your own fresh code. The recipient reviews the proposed address in **My account**, approves it with their own code and follows the link in the new mailbox. This requires outgoing mail.
- The activity log records the actor, affected account or organization, time and changed fields. Confirmation links and previous personal values stay out of these events.
- Set per-**Tenant** **site limits** and **application stack limits** (leave blank for unlimited).
- Open a user's **⋮** menu and choose [**Enter as customer**](roles-and-consoles.md#enter-as-customer) to work with that user's permissions in a separate tab. Use **Revoke access** here to end an active visit.

### Activity log (`/admin/audit`)

Immutable audit trail of security-relevant actions across administrators, **Tenant** users, support visits, break-glass CLI commands, and background jobs. Select **Customer impersonation** to see visits and actions with both the administrator and customer identities.

### Logs (`/admin/logs`)

Inspect live service logs (`hp-web`, `hp-api`, `hp-docker-executor`, `hp-host-agent`, Traefik, MariaDB, mail relay) via `hp-host-agent` without needing SSH access.

---

## Panel

### Updates (`/admin/updates`)

- Check for new Hosting Panel releases and trigger safe in-place upgrades (`hp-panel-update` systemd unit—runs `hp-update` with health verification and automatic rollback).
- Refresh OS package lists (`hp-os-refresh`) and apply OS security upgrades (`hp-os-upgrade`) via fixed root systemd path units.

### Branding (`/admin/branding`)

Select **Global** to edit the central sign-in page, the administration console and the defaults for all customers. Select **Customer**, choose an organization and click **Open** to edit just that company. The customer menu also links directly to the editor. The brand stays with the organization when its applications move to another server.

Each field starts with the global value. **Inherit** follows future changes to that value. Editing a field replaces it for this customer. Use **Hide** to omit optional content, such as a provider link, even when it exists globally. Review both languages and theme previews, then use **Save and publish** to apply text, appearance and images together.

The global and customer editors share three tabs.

- **Identity & Look:** panel name (up to 40 characters), accent colour (`Blue`, `Teal`, `Violet`, or `Rose`), optional light/dark logos (`PNG`/`WebP`/`JPEG`, max 256 KB) and browser favicon (`PNG`/`ICO`/`WebP`, max 64 KB), optional `Hide text name next to the logo` toggle, and live light/dark UI preview.
- **Sign-in & Footer:** localized (`IT`/`EN`) sign-in subtitle, browser `<meta name="description">`, footer/copyright text, institutional links (`supportEmail`, `supportUrl`, `websiteUrl`, `privacyUrl`, `termsUrl`), and live sign-in preview.
- **Email & Templates:** sender display name, optional `Reply-To`, subject prefix, structured header style (`accent`, `surface`, `minimal`) with inline CID logo toggle, localized custom header/footer copy, per-template copy overrides for password reset, alert notifications, address confirmation, administrator approval and change notification with safe placeholder validation, live HTML/plain-text preview, and real test-email delivery using the saved configuration.

Customer change requests and corrections use the approved branding with fixed wording in the recipient’s language. The messages omit personal values and reasons. Sign in to **Users** to review requests or **My account** to check your own changes.

#### Delegation and messages

Under **Domain & permissions**, grant the customer owner access to **Identity & Look**, **Sign-in & Footer**, or both. Both switches start off. Revoking a grant stops further edits and keeps the published appearance. Owners can publish directly to the panel. Review each owner change before approving it for outgoing messages. Until approval, messages retain the last administrator-approved value or the inherited default.

Only administrators manage templates, sender details, test deliveries and domains. The SMTP relay and sending address remain global. Send a test after saving to check the approved version. Customer notifications use the active dedicated address when available and otherwise link to the central panel. Server alerts keep the global brand and address. Password reset links always open the central panel. A request on a dedicated address uses that company's brand for its members. On the central address a shared account gets the global brand and a single-company account gets that company's brand.

#### Dedicated sign-in address

1. Open **Domain & permissions** and enter an unused hostname such as `panel.example.com` for the customer. Keep the central panel available throughout setup.
2. At the DNS provider, point the hostname's A record only to the displayed public IPv4 address. Remove any AAAA record for this hostname. Publish the exact TXT value shown at `_hp-verify.panel.example.com` and keep it there for ongoing checks.
3. Allow inbound HTTP and HTTPS on ports 80 and 443. Run the verification after DNS propagates. The address stays pending until the ownership check, DNS destination and Let's Encrypt certificate are valid. The panel handles renewal.
4. Sign in with a member account on the active address. Only members of that customer can use it. Use the central address for administration and company switching.

The panel retries checks and reports problems to the administrator. An expired certificate, failed verification or a check older than 15 minutes makes the address unavailable. Members can still use the central panel. Disable the address to withdraw the route. Removing the customer deletes its branding, assets and domain assignment and retains the audit trail. Reuse requires a fresh DNS proof.

After upgrading, users with existing sessions on public addresses need to sign in again because sessions are bound to the sign-in hostname.
