# Hosting Panel Documentation

This documentation is organized by goal: start a server, use the panel, understand the architecture, operate production systems, or develop locally.

---

## 1. Getting Started

| Document | What you will learn |
| :--- | :--- |
| [Installation Guide](getting-started/installation.md) | Install Hosting Panel on a fresh Ubuntu or Debian server, configure DNS, enroll 2FA, and back up encryption keys. |
| [Multi-Node Setup](getting-started/multi-node-setup.md) | Create **Cluster**s, **Fault Domain**s, and **Node Pool**s, and enroll remote Worker, Edge, and Data **Node**s via SSH or a 1-liner. |

## 2. Using the Panel

| Document | What you will learn |
| :--- | :--- |
| [Roles & Consoles](user-guide/roles-and-consoles.md) | Understand the 4 built-in roles, the Admin Console vs Customer Console, support visits, and security basics. |
| [Admin Guide](user-guide/admin-guide.md) | Navigate every Admin Console section: Health, Server, Applications, Templates, Certificates, Firewall, Email, Backups, Notifications, Users, Activity log, Logs, Updates, and Branding. |
| [Customer Guide](user-guide/customer-guide.md) | Create and manage WordPress sites and multi-service application stacks, web addresses, files, SFTP, databases, scheduled tasks, backups, and notifications. |
| [Database passwords (ADR-0039)](architecture/adr/0039-application-databases.md) | Why built-in database passwords must be saved during setup and how the panel protects them afterwards. |

## 3. Architecture

| Document | What you will learn |
| :--- | :--- |
| [Architecture Overview](architecture/overview.md) | How the **Control Plane**, split daemons (`hp-docker-executor`, `hp-host-agent`), Traefik **Data Plane**, and PostgreSQL Outbox work together. |
| [Multi-Node & High Availability](architecture/multi-node-and-ha.md) | Outbound SSE/Ed25519 tunnels, WireGuard mesh, centralized ACME broker, live DNS failover, **HA Tier**s, **Managed Service**s, and **Fencing Epoch**. |
| [ADR-0038 amendment](architecture/adr-0038-live-backups.md) | Review the safeguards for live file copies and staged MariaDB backups. |
| [Security Model](architecture/security-model.md) | Privilege separation, zero-`docker.sock` rules, signed IPC, `AES-256-GCM` secrets, container hardening, `nftables`, and 5-gate `shared` **Node Pool** isolation. |

## 4. Operations

| Document | What you will learn |
| :--- | :--- |
| [Upgrades & Maintenance](operations/upgrades-and-maintenance.md) | Upgrade or roll back servers with `hp-update`, decommission workers safely, and manage OS and firewall updates. |
| [Backups & Recovery](operations/backups-and-recovery.md) | Configure S3 and local **Backup Target**s, restore a lost panel with `hp-restore-panel`, and use `hp-accounts` / `hp-break-glass` recovery tools. |
| [Live Application Backups](operations/live-application-backups.md) | Configure eligible templates and verify a live backup and recovery. |
| [Troubleshooting](operations/troubleshooting.md) | Diagnose health check issues, stuck operations, ACME/TLS failures, mail relay queues, notification errors, and WireGuard tunnel status. |
| [Dedicated server checks for 0.27.0](operations/acceptance-0.27.0.md) | Review the update, reboot, storage, TLS, routing and browser results from 23 December 2026. |

## 5. Development & Contracts

| Document | What you will learn |
| :--- | :--- |
| [Local Development](development/local-development.md) | Monorepo structure, Zero-Docker / Simulator / Docker dev modes, demo accounts, and verification commands. |
| [Domain Glossary](../GLOSSARY.md) | Canonical definitions for platform terms. |
| [OpenAPI 3.1 Contract](api/openapi.yaml) | Complete REST API specification verified against all API controllers. |
| [Design System](../DESIGN.md) | UI visual tokens, layout rules, and component guidelines. |
| [Operating Contract](../HARNESS.md) | Engineering security invariants and verification protocol. |
