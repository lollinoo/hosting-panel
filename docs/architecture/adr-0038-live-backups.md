# ADR-0038 amendment K15 — opt-in live application backups

Accepted for #58. This amends K2, K4 and K12 for copying only. Restores and their safety backups still require every component at rest. The operation retains the existing stack lock, executor lane, job labels, tenant checks and repository layout.

A server administrator may declare an `x-hp-backup` method per named volume in an application template. Omitting it is equivalent to `stop`. The control plane leaves the stack running only for a normal manual or scheduled backup of a running stack when the applied, signed-request plan accounts for every present volume and every method is live. A mixed plan takes the normal stopped path. Failure of an opted-in job fails that copy and leaves the application serving. There is no automatic retry with a different method.

- `files` allows a read-only restic copy of plain files. File changes can span different instants. There is no cross-volume transaction.
- `mariadb` requires the approved MariaDB image digest and its single data volume. A fixed helper from that image shares the verified database component's network namespace for a loopback connection. It reads the source volume read-only and writes only to a new disposable staging volume. The official image creates a local healthcheck account with the fixed backup grants at first database initialization. The job uses that account's existing local credential without passing it through the API, Docker environment or command line. A second isolated helper runs prepare offline. Neither helper receives a destination, adds capabilities or writes to live database files. Restic reads only the prepared copy of this database.
- The executor verifies the applied plan, all running components and owned volumes before accepting a live copy. A live copy cannot authorize a restore as a safety copy. A lost response is recovered through reads as before.
- The unchanged snapshot tree contains each data directory under `/data/<volume key>`. Existing restore, download and retention rules continue to apply.

See [operator notes](../operations/live-application-backups.md).
