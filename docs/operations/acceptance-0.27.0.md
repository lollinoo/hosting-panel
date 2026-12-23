# Dedicated server checks for 0.27.0

On 23 December 2026 the team tested the published 0.27.0 release on a disposable dedicated server for [#101](https://github.com/lollinoo/hosting-panel/issues/101). The browser run used a separate local production build. These checks cover the configurations listed here.

## Update and restart

The operator verified both archive checksums, checked a PostgreSQL dump with `pg_restore` and confirmed the operation queue was idle. The operator ran `hp-update` from 0.27.0 back to 0.26.0, then from 0.26.0 to 0.27.0. Both releases passed the updater's health checks. All three original containers stayed up during the updates.

The outgoing API exceeded the 90-second stop timeout on both updates. During the subsequent host reboot, PostgreSQL terminated a connection while the API was shutting down. The API exited with an error. [#649](https://github.com/lollinoo/hosting-panel/issues/649) tracks shutdown. After the boot ID changed, PostgreSQL and all four panel services were active, the same three containers were running and the readiness endpoint returned HTTP 200.

The operator checked and reapplied the installed firewall file directly after the upgrade. It matched the release and the server had no custom set entries. The panel's IPv4 and IPv6 metadata drops and Docker's two forwarding jumps were present after the reapply and after reboot. The separate firewall suite first passed 18 of 19 checks. With the original legacy fixture restored in [#648](https://github.com/lollinoo/hosting-panel/pull/648), it passed all 19 including IPv6.

## Isolated checks on the server

The following 0.27.0 checks ran before the release cycle using throwaway data.

| Check | Result | Scope |
| --- | --- | --- |
| Local backup and restore | 16 passed, 2 root cases skipped | Local repository, two destinations and a RustFS substitute for S3. A root run timed out during MariaDB setup. |
| Storage guards | 4 expected outcomes | A temporary mount in a separate executor sandbox refused a 64 MiB volume, accepted 1200 MiB and rejected a read-only remount and incorrect ownership. The installed unit stayed unchanged. |
| Manual TLS | 20 passed | Test certificates, Pebble and a private proxy, including rotation and restart. |
| Application routing | 26 passed | Redirect, password protection, compression and path rules on a private proxy. |
| Catalog WordPress | 29 passed, 1 root case skipped | Disposable WordPress and MariaDB containers. The host firewall check was skipped. |
| Generic service restart | 8 passed | A simulated loss of temporary secret files followed by a container restart. |

## Browser and product decisions

Chromium 158 ran against the production web build of `3c44396` using PGlite and the local simulator. The browser run opened the WordPress import wizard and application pages, saved all four address options as a customer and checked the pending publication notice. Password fields reopened blank. Customer labels used application terminology.

The owner retained PEM-only certificate import, disabled encrypted `.zip.age` exports and WordPress as the sole site type.

## Remaining acceptance checks

- [Public DNS, commercial PEM and catalog WordPress](https://github.com/lollinoo/hosting-panel/issues/650) require a test domain, certificate and a post-update run on that domain.
- [Provider S3 round trip](https://github.com/lollinoo/hosting-panel/issues/651) requires a disposable bucket prefix.
- [Full panel recovery](https://github.com/lollinoo/hosting-panel/issues/652) requires a clean target installation.
- [Legacy services and the console firewall action](https://github.com/lollinoo/hosting-panel/issues/653) require a service created on 0.5.0 and an authenticated administrator session.
