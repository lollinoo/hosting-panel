-- Whether the application had a live web address open to everyone (no password, not a redirect, not being removed) when a
-- backup of it was taken (issue #374). A template that opens its first-time setup in the browser keeps its addresses
-- behind a password until the setup is done (ADR-0036 section 8.11): a backup taken while none was open to everyone
-- predates the setup, so restoring it while one is open would show the setup page again to whoever arrives first. NULL
-- on every existing row, and it counts as "no open address" there: the restore of such a backup asks for a password
-- first, which is the safe side. Additive: the previous release, after an automatic rollback, selects the columns it
-- names and inserts rows that do not name this one (they stay NULL). Safe to run again.
ALTER TABLE app_stack_backups ADD COLUMN IF NOT EXISTS had_open_address BOOLEAN;
