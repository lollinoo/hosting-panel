# ADR-0039 D4 — Built-in database passwords

The owner accepted option C of [issue #351](https://github.com/lollinoo/hosting-panel/issues/351) on 2026-12-23. This decision supplements [the original database and private link design](https://github.com/lollinoo/hosting-panel/blob/9686aecfab48abd85c8805824a328b893268580e/docs/architecture/adr/0039-application-databases.md#d4--credenziali).

Customers enter their own password or accept a suggestion generated in their browser. The setup form permits copying the suggestion before submission. After setup the secret remains write-only, including through the private link and API. This preserves the [operating contract](../../../HARNESS.md#built-in-database-passwords) and avoids exposing a credential to anyone who can later access the application.

MariaDB and PostgreSQL use the supplied passwords when initializing an empty data directory. Changing a stored secret alone cannot rotate an initialized database password. This decision adds no read or rotation endpoint. The [customer guide](../../user-guide/customer-guide.md#saving-database-passwords) explains what to save and when.
