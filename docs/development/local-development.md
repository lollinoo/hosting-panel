# Local Development

Hosting Panel is a TypeScript monorepo managed with `pnpm` workspaces. You can run the full panel locally without Docker using embedded PostgreSQL (`@electric-sql/pglite`), or against real local Docker containers.

---

## Prerequisites

- **Node.js:** `>= 26.0.0` (see `.node-version`)
- **Package manager:** `corepack pnpm`
- **PHP (with `ZipArchive`):** Needed when running the full test suite (WordPress sendmail/zip tests)

---

## Monorepo Layout

```text
hosting-panel/
├── apps/
│   ├── api/                 # Control Plane API (NestJS 12 + Fastify 5, Outbox, Reconcilers, CLIs)
│   ├── web/                 # Admin & Customer UI (Next.js 16 App Router, shadcn, Tailwind v4, JWE BFF)
│   ├── docker-executor/     # Isolated Docker Engine daemon (signed IPC, Traefik files, backups, stacks)
│   └── host-agent/          # Isolated host daemon (telemetry, nftables, WireGuard sync, shared-readiness)
├── packages/
│   ├── config/              # Shared TypeScript, ESLint, and workspace runner scripts
│   ├── contracts/           # Shared Zod DTOs, roles/permissions, IPC auth, template schemas
│   ├── authz/               # Default-deny RBAC + ABAC engine and cross-tenant 404 isolation
│   ├── hosting-domain/      # Canonical domain entities, revision hashing, drift detection
│   ├── policy-engine/       # Placement admission, quota checks, template & Compose security validators
│   ├── executor-contracts/  # Typed IPC contracts for hp-docker-executor
│   ├── host-agent-contracts/# Typed IPC contracts for hp-host-agent
│   └── database/            # Drizzle ORM schema, PostgreSQL migrations (0001..0054), PGlite/pg client
├── infra/
│   ├── local/               # Local Docker Compose (PostgreSQL 18, Redis 7, Keycloak 26 on 127.0.0.1)
│   ├── linux/               # Install, update, worker bootstrap/enroll, restore, and acceptance scripts
│   ├── systemd/             # Hardened systemd service and root path units
│   └── release/             # Linux x64 release archive builder and smoke test
├── docs/                    # User guides, architecture, operations, development, and OpenAPI 3.1 spec
├── DESIGN.md                # UI design system (every UI change follows and updates it)
├── HARNESS.md               # Engineering security invariants and verification protocol
└── AGENTS.md                # Issue-first development and release workflow
```

---

## Development Modes

### 1. Zero-Docker / Local Simulator (Fastest)

Runs in-process PostgreSQL 18 (`@electric-sql/pglite`) with Dev OIDC and demo seed data—no Docker required.

```bash
corepack enable
corepack pnpm install
corepack pnpm run build

# Terminal 1 — Control Plane API (choose disabled or in-memory simulator runtime):
corepack pnpm run dev:api      # API on http://127.0.0.1:4000
# or:
corepack pnpm run dev:api:sim  # API with in-memory executor & host-agent simulator

# Terminal 2 — Web UI + BFF:
corepack pnpm run dev:web      # UI on http://127.0.0.1:3000
```

### 2. Local Docker Runtime

Test real Docker container provisioning, Traefik routing, and backups on a Linux machine with Docker Engine running:

```bash
corepack pnpm run dev:docker
```

Optional external backing services (PostgreSQL 18, Redis 7, Keycloak 26 bound strictly to `127.0.0.1`) live in `infra/local/docker-compose.yml`. Copy `.env.example` to `.env` to override local defaults (`.env` is never used in production).

---

## Demo Accounts

> **Development only.** Demo accounts exist only when `HP_SEED_DEMO=true` (enabled by `dev:api` and `dev:api:sim`, always `false` in production).

All seeded demo accounts use the password **`demo-password-123`**:

| Email | Role | Notes |
| :--- | :--- | :--- |
| `infra@hcp.local` | `infrastructure_admin` | Requires 2FA — fixed TOTP secret: **`JBSWY3DPEHPK3PXP`** |
| `hosting@hcp.local` | `hosting_admin` | Hosting manager console access |
| `elena@acme.it` | `customer_owner` | Owner of demo **Tenant** `Acme S.r.l.` |
| `marco@acme.it` | `customer_collaborator` | Collaborator in `Acme S.r.l.` |
| `giulia@gamma.it` | `customer_owner` | Suspended **Tenant** (`Gamma`) for testing suspension flows |

---

## Verification Commands

Run the full verification suite before marking any pull request ready:

```bash
corepack pnpm run build
corepack pnpm run lint
corepack pnpm run typecheck
corepack pnpm run test
```

Additional useful commands:

```bash
# Build and smoke-test a Linux x64 release archive
corepack pnpm run release:build
corepack pnpm run release:smoke dist-release/hosting-panel-<version>-linux-x64.tar.gz

# Preview the next automatic version bump without editing files
bash scripts/devflow/bump-version.sh --dry-run
```

---

## Contribution Workflow

Every change follows the issue-first workflow documented in [`AGENTS.md`](../../AGENTS.md):

1. Open or reuse a tracking GitHub issue (`[BUG-NN]`, `[FEAT-NN]`, `[DOCS-NN]`, etc.).
2. Start a branch and draft PR with `bash scripts/devflow/start.sh <issue> "<type>(<scope>): <description>"`.
3. Commit in small atomic Conventional Commits; never bump `package.json` versions or edit `CHANGELOG.md` manually on a branch.
4. Keep UI changes aligned with [`DESIGN.md`](../../DESIGN.md) and security boundaries aligned with [`HARNESS.md`](../../HARNESS.md).
