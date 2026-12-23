# Customer Guide

This guide explains how **Tenant** owners (`customer_owner`) and collaborators (`customer_collaborator`) create and manage **Workload**s in the **Customer Console** (`/apps`).

---

## Signing in and switching companies

The central address opens your company directly if you belong to one company. If you have several, select one after sign-in. Use **Switch company** in the sidebar's application menu to change it later. Save your work first. Switching reopens the applications page in other customer tabs on the same address. The logo, applications, permissions and notification settings follow your selection.

A company's dedicated address shows its brand before sign-in and opens only that company. Use the central address to switch companies or if the dedicated address is unavailable. Password reset links always open the central address and change your password for all companies.

## Branding (`/account/branding`)

If an administrator grants you access as the company owner, open **Account → Branding**. You can edit the company's identity and appearance, the sign-in page and footer, or both, depending on your grants. **Inherit** follows the provider's current and future settings. Edit a value to customize it or choose **Hide** to omit optional content. Check the previews, then choose **Save and publish**. Changes appear in your company's panel immediately. An administrator approves their use in outgoing messages and manages the dedicated address.

## Your Applications (`/apps`)

The main page lists all your **WordPress sites** and **multi-service application stacks** together, showing status, type, primary web address, and last update.

Click **New application** (`/apps/new`) to create either:
- A **WordPress site** (built-in managed stack with PHP, MariaDB, SFTP, File Manager, and WP tools), or
- An **Application stack** from any template published by your **Platform Operator** (such as containerized WordPress, standalone MariaDB / PostgreSQL / Valkey databases, or custom multi-service templates).

Every long-running action (creation, deploy, backup, restore, PHP change) shows live progress without blocking navigation.

### Saving database passwords

1. When installing the standalone MariaDB or PostgreSQL application, enter a password from your password manager or choose **Suggest a password**. For a suggestion, select **Copy** and save it in your password manager before continuing. If the browser blocks copying, select the text and copy it manually.
2. Save the database password under the company and application name. MariaDB also asks for a separate administrator password. Store it separately and use the database password for connected applications.
3. After setup, the database **Overview** shows private connection details. Retrieve the password from your password manager. The panel cannot show it again.

If you lose the password, contact your hosting provider for recovery. Editing the saved secret in **Data and backups** alone leaves the password inside an initialized database unchanged. The built-in Valkey template has no password field.

---

## Managing a WordPress Site (`/sites/<siteId>`)

Selecting a WordPress site opens its seven tabs:

### 1. Overview
- Start, stop, or restart the site.
- Switch the PHP version between **PHP `8.3`**, **`8.4`** (default), and **`8.5`**.
- Delete the site (requires typing the site name to confirm).

### 2. WordPress
- Inspect installed WordPress core, plugin, and theme versions.
- Run updates with an automatic pre-update backup snapshot.
- Reset a WordPress administrator's password directly from the panel.
- **Import an existing WordPress site** (`/sites/<siteId>/wordpress/import`): Upload files and a SQL dump from an external WordPress installation. The panel takes a safety snapshot first and rolls back automatically if the import fails.

### 3. Web addresses
- Add primary and alias domain names.
- Run built-in DNS checks to confirm your `A` / `AAAA` records point to the server (or **Edge Node**s).
- Enable automatic **Let's Encrypt HTTPS** (with optional HSTS) or assign a custom **PEM TLS certificate** uploaded by you or your administrator.

### 4. Files & SFTP
- **Web File Manager** (`/sites/<siteId>/files`): Browse directories, edit text files online, upload/download files, move/rename/delete items, and create or extract `.zip` archives.
- **SFTP Access** (`/sites/<siteId>/files/sftp`): Create chrooted SFTP users scoped to the site's files, reset passwords, or revoke access. Connect over TCP port **`2222`** (or the custom port configured by your **Platform Operator**).

### 5. Database
- Create additional MariaDB databases and database users scoped to the site, manage per-database grants, and reset user passwords.
- Launch **phpMyAdmin** directly from the panel with single-click authenticated sign-on (proxied privately through the panel—never exposed directly on a public port).

### 6. Backups
- Trigger on-demand encrypted backups and view scheduled backup history.
- Restore a previous snapshot (the panel verifies integrity and protects existing data before writing back).
- Download a portable `.zip` archive of a backup snapshot.

### 7. Logs
- Inspect live PHP/web container logs for debugging errors.

---

## Managing an Application Stack (`/apps/<stackId>`)

Selecting a multi-service application stack opens its six pages:

### 1. Overview
- View the live health of every component in the stack.
- Start, stop, restart, or redeploy the application.

### 2. Web addresses
- Add web addresses with automatic Let's Encrypt HTTPS.
- Designate one address as the **primary address** (exposed to templates as `HP_APP_HOST`).
- Configure per-address routing options (without restarting containers):
  - **Redirect** to another address of the same application.
  - **Password protection** (HTTP Basic Auth; passwords are stored only as hashed verifiers).
  - **HTTP compression** (gzip/brotli).
  - **Path routing rules** (up to 4 path prefixes routed to specific ingress components/ports of the stack).

### 3. Data and backups
- **Volumes:** View persistent data volumes attached to the application.
- **Private database links:** Link your application privately to a standalone database application (`mariadb`, `postgresql`, or `valkey`) owned by your **Tenant**. Linked databases attach to your application's isolated private network without public ports or container restarts.
- **Backups & restore.** Create a backup, enable nightly backups or restore an earlier snapshot. The confirmation says whether the application can stay online. Live files may change during the copy. A restore always stops the application and takes a safety backup first.
  > **Note:** An application backup covers that application's own volumes. Linked databases are backed up independently on their own **Data and backups** page.

#### Recover a deleted application

1. Open **New application → Recover a deleted application** in the company that owned it. Select a backup by name and date, enter a new name and choose **Install privately**.
2. Wait for installation to finish. The panel uses the original template version, public settings and saved credentials. It leaves web addresses and private database links for you to set up.
3. Under **Data and backups**, choose **Restore** on the copy labelled with the deleted application's name. Type the **new** name to confirm. The panel saves the new application's current data before writing the backup.
4. Verify the contents before reconnecting other applications or adding public addresses.

Complete both steps before the backup expires. The original template must remain enabled and the original server allocation must be active. A backup with missing credentials cannot be used. This can affect applications deleted before this recovery feature was available.

### 4. Tasks
- Run allowlisted one-off maintenance commands defined by the application's template (for example, cache flushes or migrations).
- Enable or configure recurring schedules and inspect masked run output and exit status.

### 5. Settings
- Update template parameters and write-only secrets (secrets are encrypted with `AES-256-GCM` and can never be read back after saving).
- Upgrade the application when your **Platform Operator** publishes a newer template version.
- Remove the application (optionally keeping or destroying its persistent volumes).

### 6. Logs
- View live component logs with configured secrets automatically masked.

---

## Account & Notifications

### Notifications (`/account/notifications`)
Configure **Tenant**-scoped alert channels (Email, signed HTTPS Webhook, or Telegram) to get notified about your own applications' health, backups, and TLS certificates. Your channels never receive alerts about other **Tenant**s or platform-internal events.

### Account (`/account`)
- Open **Personal details → Edit details** to change your name or choose Italian or English. Password and two-factor settings have separate controls.
- Choose **Change email**. With two-factor authentication, enter a fresh code and confirm the new mailbox. Otherwise, enter your current password and confirm both mailboxes. If outgoing mail is unavailable or you cannot access your old mailbox, contact your server administrator.
- Your current address works until you finish. Open each link and press **Confirm address** within 30 minutes. Review the pending request in **My account** to cancel it or resend the outstanding links. Only the latest links work. An address linked to another account, even a disabled one, is unavailable.
- The change ends all sessions and invalidates outstanding password reset links. A notice goes to your previous address when possible. Sign in again with your new email and existing password and authenticator.
- If you own an active organization, choose **Rename company** on its row. The new name appears for everyone in that organization. Access and web addresses stay the same.
- If you are a `customer_owner`, invite and manage your **Tenant**'s collaborators.
