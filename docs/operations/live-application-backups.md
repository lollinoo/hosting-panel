# Live application backups

Application backups normally stop the stack. A server administrator can opt in by publishing and deploying a new template version. Existing templates and installations keep their current behavior. Update the control plane and every worker before publishing a template that uses these fields.

## Configure a template

In the application template editor, set the backup method on each top-level named volume. For example, a copy of the WordPress and MariaDB template uses this declaration.

```yaml
volumes:
  site:
    x-hp-backup: files
  database:
    x-hp-backup: mariadb
```

For the standalone MariaDB template set `x-hp-backup: mariadb` under `data`. Declaring `stop`, omitting a method or keeping a volume from an earlier version outside the applied plan makes the whole application use a stopped backup. PostgreSQL and Valkey require stopped backups.

| Method | When to use it |
| --- | --- |
| `files` | Plain files on WordPress or unprivileged nginx. Files may change during the copy. Use a stopped backup if files and database contents must correspond to one instant. |
| `mariadb` | The built-in MariaDB 12.3.3 image digest, with one writable volume at `/var/lib/mysql` and the normal listener on port 3306. The job runs a physical backup and prepares it offline before upload. |

The database image initializes a loopback healthcheck account with the fixed backup grants at first startup. On an existing data directory, have the database administrator verify the image-generated `.my-healthcheck.cnf` and the local healthcheck account's `RELOAD`, `PROCESS`, `LOCK TABLES` and `BINLOG MONITOR` grants before opting in. The panel does not modify existing SQL accounts. Keep the default stopped backup if those prerequisites cannot be met. Never put credentials into the template.

## Check the result

1. The Docker data disk must have free space for twice the apparent size of each MariaDB data directory plus 1 GiB when staging starts. Each destination is processed separately and may capture a slightly different instant.
2. On the running application's **Data and backups** page, confirm the availability notice says it will stay online. Start a manual backup and verify the application answers throughout. The operation must finish successfully and the list must show a usable copy. The nightly schedule uses the same policy.
3. A missing grant, inaccessible source, failed prepare step or failed upload fails that copy. The application stays running. Check each destination before relying on its backup. To return to stopped backups, deploy a template version with the method omitted or set to `stop`.
4. A restore still stops the application and creates a safety copy first. Use the same database image. The snapshot contains a prepared data directory, and restoring it replaces later changes.

## Disposable verification

After `corepack pnpm run build:tests`, with the pinned MariaDB and restic images present locally, run `node infra/linux/accept-app-stack-live-backups.mjs` on a Linux Docker host. It uses unique local volumes, publishes no ports and pulls no images. It writes pairs of rows in transactions while the database is copied, restores the prepared snapshot and checks the pairs on a fresh startup. The [ADR-0038 amendment](../architecture/adr-0038-live-backups.md) describes the executor boundaries.
