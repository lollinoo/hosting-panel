# Changelog

Written automatically after every merge on the main branch. Do not edit by hand.

---

### Support manual DNS-01 challenges for site certificates (2026-12-24)
*hosting-panel v0.30.0*

**New Features**
- **tls**: Support manual DNS-01 challenges for site certificates

**Bug Fixes & Stability**
- **updates**: Check and fetch private panel releases

---

### Guide cloud connections with a setup wizard (2026-12-24)
*hosting-panel v0.29.0*

**New Features**
- **backups**: Guide cloud connections with a setup wizard

---

### Add audited customer impersonation for server administrators (2026-12-24)
*hosting-panel v0.28.0*

**New Features**
- **auth**: Add audited customer impersonation for server administrators
- **accounts**: Edit profiles, sign-in emails and organization names
- **branding**: Scope panel identity to each customer
- **web**: Include site pages in customer search
- **ha**: Complete automated certificate renewal and runtime wiring
- **backups**: Add opt-in live files and MariaDB backups
- **backups**: Restore deleted apps for the same customer
- **backups**: Add encrypted rclone transport
- **backups**: Connect five cloud storage providers
- **backups**: Manage private and shared cloud targets
- **backups**: Schedule and monitor deferred copies
- **backups**: Support owner encrypted archives
- **backups**: Recover the panel from cloud storage

**Bug Fixes & Stability**
- **dns**: Preserve records when all edges are offline
- **backups**: Preserve completed copies during recovery
- **web**: Distinguish branding outages from missing pages
- **ha**: Renew leases throughout background jobs
- **dns**: Publish existing records when enabling a provider
- **backups**: Avoid false failures after panel restore
- **web**: Use shared branding on the company picker
- **alerts**: Isolate control plane health from workers
- **dns**: Reflect disconnected edges in health
- **backups**: Retire partial backups without usable copies
- **web**: Localize the sign-in preview consistently
- **cli**: Scope installation updates to the local host
- **import**: Settle safety copies after preflight failure
- **web**: Select the alerting company from central links
- **restore**: Serialize panel restores before staging
- **api**: Wait for service-free site deletion to settle
- **backups**: Schedule warm copies for connected workers
- **web**: Clear pending audit filter edits
- **update**: Fail when required worker unit installation fails
- **databases**: Differentiate permanent tool faults from outages
- **web**: Honor language choices on public account forms
- **web**: Derive upload and editor limits from constants
- **api**: Drain elected SFTP jobs before stopping PostgreSQL

**Performance & Refactoring**
- **executor**: Share service resource ceilings

**Maintenance, CI & Documentation**
- **firewall**: Use the original upgrade ruleset fixture

---

### Enrich panel branding with logos, login details, and email templates (2026-12-19)
*hosting-panel v0.27.0*

**New Features**
- **branding**: Enrich panel branding with logos, login details, and email templates

**Maintenance, CI & Documentation**
- **hosting-panel**: Recreate clear and concise repository documentation

---

### Enable multi-node site placement and remote execution (2026-12-19)
*hosting-panel v0.26.0*

**New Features**
- **sites**: Enable multi-node site placement and remote execution
- **backups**: Enable remote app stacks and cross-host per-tenant backups
- **edge**: Bootstrap edge workers, WireGuard upstreams, and edge route reconciliation
- **dns**: Add live Cloudflare, Hetzner, and OVH DNS failover sync and reconciler
- **ha**: Add site move, host drain, and warm-failover sync scheduler
- **ha**: Add live self-fencing, automated quorum failover, and external active-active services

---

### Add cluster lifecycle, NAT profiles, WireGuard sync, and safe host deletion (2026-12-18)
*hosting-panel v0.25.0*

**New Features**
- **nodes**: Add cluster lifecycle, NAT profiles, WireGuard sync, and safe host deletion
- **web**: Redesign infrastructure tabs, readable tables, cluster/NAT/delete UI, and clear errors

---

### Fix worker bootstrap node.sh sourcing, packages, and permissions (2026-12-18)
*hosting-panel v0.24.1*

**Bug Fixes & Stability**
- **nodes**: Fix worker bootstrap node.sh sourcing, packages, and permissions

---

### Add dual-mode worker provisioning wizard and path-scoped tunnel ingress (2026-12-17)
*hosting-panel v0.24.0*

**New Features**
- **nodes**: Add dual-mode worker provisioning wizard and path-scoped tunnel ingress

---

### Let templates declare whether they accept external databases (2026-12-17)
*hosting-panel v0.23.0*

**New Features**
- **app-templates**: Let templates declare whether they accept external databases
- **web**: Align WordPress creation with the application wizard
- **admin**: Let administrators create applications from any template
- **web**: Adopt Catalog and Drawer layout across panel configuration pages
- **control-plane**: Add multi-node foundation, outbound enrollment and ha locks
- **scheduling**: Add node pools, shared-readiness xfs probe and scheduler
- **edge**: Add centralized acme broker, per-edge tls push and dns failover
- **ha**: Add managed services, ha workloads, tenant backup keys and self-fencing

**Bug Fixes & Stability**
- **web**: Keep Firewall summary cards compact and map stale CSRF in AdminNewSite
- **web**: Fall back when crypto.randomUUID is unavailable over HTTP

**Performance & Refactoring**
- **ci**: Speed up ci, release, tests and pre-push

**Maintenance, CI & Documentation**
- **architecture**: Add domain glossary and multi-node ha adrs

---

### Redesign the terminal with a coloured prompt and output (2026-12-09)
*hosting-panel v0.22.0*

**New Features**
- **web**: Redesign the terminal with a coloured prompt and output
- **web**: Name the panel and pick its accent in a branding page
- **web**: Put table row actions in a three-dot menu and set the alignment and icon rules
- **web**: Restyle the sign-in and account pages
- **web**: Restyle the admin health page
- **web**: Restyle the admin server and updates pages
- **web**: Restyle the email, backup and notification pages
- **web**: Restyle the templates pages
- **web**: Restyle the users, activity log and logs pages
- **web**: Split a customer application into pages
- **web**: Restyle the admin applications pages
- **web**: Restyle the customer application list and creation pages
- **web**: Restyle the customer site addresses, files and logs pages
- **web**: Restyle the traffic, security and registry pages
- **web**: Restyle the customer site databases, backups and WordPress pages
- **web**: Restyle a customer application's pages
- **web**: Restyle the admin terminal and not-found pages
- **web**: Give every whole-page load error its page header
- **web**: Put every text on the type scale and every field on the label gap
- **web**: Bring the last shared components in line with the design system

---

### Redesign foundation with colour tokens, dark theme, fonts and DESIGN.md (2026-12-07)
*hosting-panel v0.21.0*

**New Features**
- **web**: Redesign foundation with colour tokens, dark theme, fonts and DESIGN.md
- **web**: Redesign components with restyled ui kit, status pill and page patterns
- **web**: Redesign shell with grouped sidebars, account switcher, top bar, drawer and search
- **web**: Add phone search, result cues and a shared account frame to the shell
- **web**: Keep the customer frame mounted between applications and sites

**Bug Fixes & Stability**
- **web**: Show application certificate progress
- **apps**: A stopped application offers only what it can do, backups work without S3 and more
- **people**: A reset writes its change, session end and audit rows together
- **apps**: The nightly backup reads the switch again before it queues
- **sites**: An SFTP account change and its audit row are written together
- **people**: A removed customer's e-mail can own a new customer
- **executor**: The files clean-up of an application removes only the panel's own leftovers
- **sites**: A repeated owner change or retry answers its first operation
- **apps**: An application left unknown is judged by its health for the down alert
- **templates**: A Compose import note clips a platform variable's name
- **certificates**: A switch back to DNS-01 needs a DNS provider
- **backups**: An application backup or restore past its start budget is refused before it runs
- **runtime**: Recovery writes its audit row in the transaction that ends the operation
- **certificates**: An address removed during a certificate apply leaves no certificate active
- **people**: An administrator's status change waits for a removal or a reset of the same person
- **wordpress**: Recovery waits for an update's job to end before it settles the site
- **sites**: A site change that meets a certificate or owner change answers 409, not 500
- **backups**: A site restore keeps a file name's tabs and refuses an escaped database name
- **hosts**: A server cannot be allocated to a removed customer
- **sites**: A site files call is refused when the helper's start-up used its allowance
- **sites**: A site change whose deploy answer is lost waits for the executor
- **people**: A customer removal locks its people before it ends their sessions
- **sites**: A setup or update left unknown shows its step as being checked
- **certificates**: A certificate settle takes the site rows before the domain rows
- **auth**: A sign-in that meets a password reset opens no session the reset should end
- **executor**: Stop the restore database script on a failed query or an unreadable root key
- **sites**: Recovery waits while the executor still runs a site job, a purge or a deploy
- **apps**: Refuse a key or token typed into a text setting of an application
- **web**: Close the drawer on a search pick and ease the dialog overlay
- **executor**: Write the database client file with the root key owner-only
- **apps**: A later backup or task run after a lost reply starts a new operation
- **apps**: Refuse a versioned shell or a missing shell as the program of a command
- **web**: Show a template check's problems in the console's language
- **executor**: Tell an unreadable database root key apart from an unavailable server
- **web**: Name the limits, the runtime key and the unknown variable in a site template problem
- **executor**: Mark a site busy while its databases are dropped
- **web**: Give the template source limit in KiB read from the contracts

**Maintenance, CI & Documentation**
- **executor**: The simulator shows a check's first run, a looping part and a start's repair
- **readme**: A removed customer's e-mail can own a new customer
- **adr**: Correct how the WordPress tools read an unavailable engine and the site move lock order

---

### Restore customer application details (2026-12-04)
*hosting-panel v0.20.3*

**Bug Fixes & Stability**
- **web**: Restore customer application details

---

### An address stays up while a health check first runs, registry logins need applications (2026-12-04)
*hosting-panel v0.20.2*

**Bug Fixes & Stability**
- **apps**: An address stays up while a health check first runs, registry logins need applications

---

### A pre-setup backup waits for a password, a status read never hangs and more fixes (2026-12-04)
*hosting-panel v0.20.1*

**Bug Fixes & Stability**
- **apps**: A pre-setup backup waits for a password, a status read never hangs and more fixes

---

### An application chooses its backup destinations, an administrator opens its files and more (2026-12-04)
*hosting-panel v0.20.0*

**New Features**
- **apps**: An application chooses its backup destinations, an administrator opens its files and more

---

### A protected address refuses a weak password, a built-in slug no longer stops the start and more (2026-12-03)
*hosting-panel v0.19.0*

**New Features**
- **apps**: A protected address refuses a weak password, a built-in slug no longer stops the start and more

---

### A customer can be removed, a new WordPress application opens behind a password and more (2026-12-03)
*hosting-panel v0.18.0*

**New Features**
- **apps**: A customer can be removed, a new WordPress application opens behind a password and more

---

### The site overview reads its own operations, every list shows every row and more fixes (2026-12-03)
*hosting-panel v0.17.16*

**Bug Fixes & Stability**
- **web**: The site overview reads its own operations, every list shows every row and more fixes

---

### A production api needs its secrets key, no signed request is accepted twice and more fixes (2026-12-03)
*hosting-panel v0.17.15*

**Bug Fixes & Stability**
- **api**: A production api needs its secrets key, no signed request is accepted twice and more fixes

---

### A deleted site's restore leaves nothing behind, every reader reads a plan the same way and more fixes (2026-12-03)
*hosting-panel v0.17.14*

**Bug Fixes & Stability**
- **backups**: A deleted site's restore leaves nothing behind, every reader reads a plan the same way and more fixes

---

### The application page says what is true, a refused internal call is not a sign-out, logs carry no control characters and more fixes (2026-11-29)
*hosting-panel v0.17.13*

**Bug Fixes & Stability**
- **apps**: The application page says what is true, a refused internal call is not a sign-out, logs carry no control characters and more fixes

---

### A long site restore is not cut short, certificates are published again after a lost answer, terminal programs end at once and more fixes (2026-11-29)
*hosting-panel v0.17.12*

**Bug Fixes & Stability**
- **backups**: A long site restore is not cut short, certificates are published again after a lost answer, terminal programs end at once and more fixes

---

### A restore tries the second copy, a site delete waits for a restore, database links and more fixes (2026-11-29)
*hosting-panel v0.17.11*

**Bug Fixes & Stability**
- **backups**: A restore tries the second copy, a site delete waits for a restore, database links and more fixes

---

### Application backup jobs, uploads that are not cut, the installer and more fixes (2026-11-29)
*hosting-panel v0.17.10*

**Bug Fixes & Stability**
- **backups**: Application backup jobs, uploads that are not cut, the installer and more fixes

---

### Recoveries that end, grants on one site or application, the template pages and more fixes (2026-11-29)
*hosting-panel v0.17.9*

**Bug Fixes & Stability**
- **api**: Recoveries that end, grants on one site or application, the template pages and more fixes

---

### Image folders, the built-in databases, task runs, the statuses of an application and five more fixes (2026-11-24)
*hosting-panel v0.17.8*

**Bug Fixes & Stability**
- **apps**: Image folders, the built-in databases, task runs, the statuses of an application and five more fixes

---

### Unreadable executor answers, a time bound on recoveries, the generic site route, removed addresses and three more fixes (2026-11-24)
*hosting-panel v0.17.7*

**Bug Fixes & Stability**
- **api**: Unreadable executor answers, a time bound on recoveries, the generic site route, removed addresses and three more fixes

---

### Application buttons, log masking, WordPress address and uploads, image registries and five more fixes (2026-11-24)
*hosting-panel v0.17.6*

**Bug Fixes & Stability**
- **apps**: Application buttons, log masking, WordPress address and uploads, image registries and five more fixes

---

### A stopped application stays stopped when an operation is refused before create (2026-11-24)
*hosting-panel v0.17.5*

**Bug Fixes & Stability**
- **apps**: A stopped application stays stopped when an operation is refused before create

---

### A webhook cannot name the server's own public address behind address translation (2026-11-24)
*hosting-panel v0.17.4*

**Bug Fixes & Stability**
- **notifications**: A webhook cannot name the server's own public address behind address translation

---

### An application call whose answer cannot be read has an unknown outcome (2026-11-24)
*hosting-panel v0.17.3*

**Bug Fixes & Stability**
- **executor**: An application call whose answer cannot be read has an unknown outcome

---

### The wizard closes its earlier steps once the application is created (2026-11-24)
*hosting-panel v0.17.2*

**Bug Fixes & Stability**
- **web**: The wizard closes its earlier steps once the application is created

---

### An upgrade asks for the private values the new version adds (2026-11-24)
*hosting-panel v0.17.1*

**Bug Fixes & Stability**
- **apps**: An upgrade asks for the private values the new version adds

---

### One-image template form for the administrator (2026-11-24)
*hosting-panel v0.17.0*

**New Features**
- **apps**: One-image template form for the administrator

---

### Scheduled tasks in the components of an application (2026-11-24)
*hosting-panel v0.16.0*

**New Features**
- **apps**: Scheduled tasks in the components of an application

---

### Terminal and logs of an application for the server administrator (2026-11-24)
*hosting-panel v0.15.0*

**New Features**
- **apps**: Terminal and logs of an application for the server administrator

---

### Email, webhook and Telegram for the administrator and the customer (2026-11-24)
*hosting-panel v0.14.0*

**New Features**
- **notifications**: Email, webhook and Telegram for the administrator and the customer

---

### Standalone databases with a private link to applications (2026-11-24)
*hosting-panel v0.13.0*

**New Features**
- **apps**: Standalone databases with a private link to applications

---

### A failed upgrade keeps the application on the version that runs (2026-11-24)
*hosting-panel v0.12.1*

**Bug Fixes & Stability**
- **apps**: A failed upgrade keeps the application on the version that runs

---

### Backup and restore of applications (2026-11-24)
*hosting-panel v0.12.0*

**New Features**
- **apps**: Backup and restore of applications

**Bug Fixes & Stability**
- **web**: The sign-in route refuses a cross-site or non-JSON post

---

### Routing options for application addresses (2026-11-24)
*hosting-panel v0.11.0*

**New Features**
- **apps**: Routing options for application addresses

---

### Extended application format, Compose importer and WordPress from the catalog (2026-11-24)
*hosting-panel v0.10.0*

**New Features**
- **apps**: Extended application format, Compose importer and WordPress from the catalog

---

### Show a refused save inside the site template details dialog (2026-11-24)
*hosting-panel v0.9.3*

**Bug Fixes & Stability**
- **web**: Show a refused save inside the site template details dialog

---

### Hp-web stop is not logged as a failure (2026-11-24)
*hosting-panel v0.9.2*

**Bug Fixes & Stability**
- **infra**: Hp-web stop is not logged as a failure
- **policy-engine**: Refuse URL credentials with an empty user in template values

---

### Answer 400 on a malformed percent-escape in an IPC path (2026-11-24)
*hosting-panel v0.9.1*

**Bug Fixes & Stability**
- **executor**: Answer 400 on a malformed percent-escape in an IPC path

---

### Application stacks and template catalog (2026-11-22)
*hosting-panel v0.9.0*

**New Features**
- **apps**: Application stacks and template catalog

---

### Site templates and per-customer site limits (2026-11-21)
*hosting-panel v0.8.0*

**New Features**
- **sites**: Site templates and per-customer site limits

---

### Keep PR descriptions short and free of template hints (2026-11-21)
*hosting-panel v0.7.3*

**Maintenance, CI & Documentation**
- **devflow**: Keep PR descriptions short and free of template hints

---

### Require an issue link and keep the PR summary on main (2026-11-21)
*hosting-panel v0.7.2*

**Maintenance, CI & Documentation**
- **devflow**: Require an issue link and keep the PR summary on main

---

### Run only the related tests before a push (2026-11-21)
*hosting-panel v0.7.1*

**Maintenance, CI & Documentation**
- **devflow**: Run only the related tests before a push

---
