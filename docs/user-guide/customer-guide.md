# Customer Guide

This guide explains how **Tenant** owners (`customer_owner`) and collaborators (`customer_collaborator`) create and manage **Workload**s in the **Customer Console** (`/apps`).

---

## Your Applications (`/apps`)

The main page lists all your **WordPress sites** and **multi-service application stacks** together, showing status, type, primary web address, and last update.

Click **New application** (`/apps/new`) to create either:
- A **WordPress site** (built-in managed stack with PHP, MariaDB, SFTP, File Manager, and WP tools), or
- An **Application stack** from any template published by your **Platform Operator** (such as containerized WordPress, standalone MariaDB / PostgreSQL / Valkey databases, or custom multi-service templates).

Every long-running action (creation, deploy, backup, restore, PHP change) shows live progress without blocking navigation.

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
- **Backups & restore:** Stop the application to take a consistent multi-volume restic backup, enable nightly scheduled backups, or restore an earlier snapshot (the panel automatically takes a safety backup before overwriting volumes).
  > **Note:** An application backup covers that application's own volumes. Linked databases are backed up independently on their own **Data and backups** page.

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
- Update profile settings, language preference (English / Italian), theme (Light / Dark / System), password, and 2FA authenticator settings.
- If you are a `customer_owner`, invite and manage your **Tenant**'s collaborators.
