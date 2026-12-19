# Roles & Consoles

Hosting Panel separates platform operations from customer self-service across two consoles and four built-in roles. All cross-**Tenant** access returns `404 Not Found` so one **Tenant** can never discover another **Tenant**'s resources.

---

## Built-in Roles

| Role | Console | What they can do |
| :--- | :--- | :--- |
| **`infrastructure_admin`** (**Platform Operator**) | Admin Console (`/admin/*`) | Full control of **Cluster**s, **Node**s, **Node Pool**s, firewall, OS/panel updates, certificates, email relay, backup targets, templates, registry logins, branding, users, container terminal, and **Tenant** support visits. **2FA (TOTP) is mandatory.** |
| **`hosting_admin`** | Admin Console (`/admin/*`) | Manage **Tenant**s, quotas, templates, and customer **Workload**s, and read audit logs. Cannot modify host firewall, OS maintenance, or Docker engine settings. |
| **`customer_owner`** | Customer Console (`/apps`, `/sites/*`) | Full management of their own **Tenant**'s **Workload**s (sites and application stacks), web addresses, files, SFTP, databases, backups, notifications, and **Tenant** members. |
| **`customer_collaborator`** | Customer Console (`/apps`, `/sites/*`) | Work on **Workload**s within their **Tenant** according to granted permissions. Cannot manage **Tenant** membership. |

---

## The Two Consoles

### Admin Console (`/admin/*`)

Used by **Platform Operator**s (`infrastructure_admin`) and `hosting_admin` accounts.

- Opens on **Health** (`/admin/health`) so you see immediately whether any **Node**, daemon, certificate, backup, or **Workload** needs attention.
- Includes global quick search (`Ctrl+K`) across pages, applications, **Tenant**s, and users.
- See the [Admin Guide](admin-guide.md) for a walkthrough of every section.

### Customer Console (`/apps`, `/sites/*`)

Used by **Tenant** owners (`customer_owner`) and collaborators (`customer_collaborator`).

- Opens on **Your applications** (`/apps`), listing both managed WordPress sites and multi-service application stacks in one view.
- Selecting any application switches the sidebar to that application's pages (Overview, Web addresses, Files/Data, Database, Backups, Tasks, Logs, Settings).
- Every asynchronous change (deploy, backup, restore, TLS update, PHP change) shows live progress via the operation timeline.
- See the [Customer Guide](customer-guide.md) for day-to-day workflows.

---

## Support Visits (Admin Viewing a Tenant)

A **Platform Operator** can open a time-bounded **Support Visit** into a **Tenant**'s view from **Users** (`/admin/users`) or the account switcher to assist customers without sharing passwords.

- A persistent banner marks the session as a support visit and offers **Back to Administration**.
- Every action performed during a support visit is recorded in the **Activity log** (`/admin/audit`) with both the operator identity and the target **Tenant**.
- Personal account pages (such as customer notification settings) are hidden during a support visit.

---

## Authentication, Sessions, and 2FA

- **Encrypted sessions:** The Next.js BFF stores sessions in `HttpOnly`, `A256GCM`-encrypted JWE cookies with CSRF protection.
- **Mandatory 2FA for administrators:** All server administrators must enroll a TOTP authenticator app. Sensitive actions—such as opening a container terminal—require a fresh 2FA code.
- **Self-service password reset:** Users can reset forgotten passwords via `/forgot-password` once outgoing email is configured (see [Admin Guide — Email](admin-guide.md#email-adminmail)).
- **Lockout & recovery:** If an administrator loses their password or authenticator device, recover access from the server CLI with `hp-accounts` (see [Backups & Recovery — Account Recovery](../operations/backups-and-recovery.md#account-and-break-glass-recovery)).
