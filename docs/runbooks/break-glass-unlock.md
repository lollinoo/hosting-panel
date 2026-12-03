# Runbook — Break-glass unlock of an operation

Operator procedure for an operation whose outcome was never confirmed (issue #201). Related: the alert
`operation_unknown` of **Amministrazione › Stato** (`ADR-0026`), the recovery that closes an operation by itself after 30
minutes of unreadable answers (issue #183, `docs/runbooks/application-stacks.md`).

The unlock is a root command on the server. The same action in the panel (point 5 of the issue) is not part of this
change: until it exists, `hp-break-glass` is the only way.

```bash
sudo hp-break-glass unlock --operation-id <id> --reason "<reason>"
```

## When to use it

Only for an operation that stays `unknown` (its history line reads «Da verificare», and after 15 minutes the **Stato**
page shows `operation_unknown`) and that the recovery does not close. The command accepts nothing else: an operation in
another status is refused. Check the executor and the host first. The recovery retries every few seconds by itself, and
closes the operation after 30 minutes of answers it cannot read, so an operation that is only waiting for an executor
that is down needs the executor, not the unlock.

## What every unlock writes

One transaction, so all of it or none of it:

- the operation becomes `failed` with `OPERATION_AMBIGUOUS` and the sentence "An administrator closed this action by
  hand because its outcome was never confirmed. Check the state before you try again." The page shows its own sentence
  in the language of the reader. Its open steps fail with "Interrupted by break-glass unlock";
- the resource of the operation is settled as the recovery settles it when it gives up reading (table below);
- one `breakglass.operation.unlock` row in the audit log (reason, previous status, lock key, resource).

The command prints the operation id, its status, the code, the sentence and the audit row id. If the closing of the
resource fails, nothing is written, the operation stays `unknown` and the command prints the error.

What the unlock never does: it sends nothing to the executor, repeats nothing and undoes nothing, because what the
action did is not known. The lock of the resource is free afterwards. The events of the operation in the outbox stay as
they are; the worker skips an event whose operation is no longer waiting, so a pass after the unlock sends nothing and
leaves the settled state alone.

## What it writes to the resource, and what to check

| Operation kinds | What the unlock writes | What you check |
|---|---|---|
| `stack.deploy`, `start`, `stop`, `restart`, `upgrade`, `rollback` | The deployment fails with `OPERATION_AMBIGUOUS`; the application is left `unknown`, and every action is offered again. | The components on the application page and the containers on the host, before anyone acts again. |
| `stack.delete` | As above, but the application is left `delete_failed`: its only action is to delete it again, which removes what is left and passes over what is already gone. | What is left of the application on the host. |
| `stack.backup` | The backup and its copies fail as `interrupted`; an application left `stopping` becomes `unknown`. | Whether a copy exists on the target. |
| `stack.restore` | As a backup, and when the restore job had been sent the pre-restore safety copy is marked as possibly half written. | The data of the application before you start it; the safety copy is the way back. |
| `stack.task` | The run is `unknown` with `outcome_lost`. | What the task changed, from its own output on the host. |
| `stack.prune` | Nothing but the operation (the next night prunes again). | Nothing. |
| `site.provision` | The site is `degraded`; **Try again** is offered on the site page. | The site on the host. Try again repeats the setup. |
| `site.delete` | The site is `degraded`; the delete was asked, so Try again is refused and deleting again stays possible. | What is left of the site, before you delete it again. |
| `site.reassign` | The site is `degraded`. | Which customer and which host the site is on. The owner may be half moved. |
| `site.tls.apply` | The desired generation of the certificates is raised, so the publisher converges again. | The certificate of the site on the **Stato** page after a few minutes. |
| `site.wordpress.update` | The last update of the site reads `failed` with `outcome_unknown`; the copy taken before it fails as `interrupted`. | The WordPress version the site runs. |
| `site.backups.create`, `prune` | The backup and its copies fail as `interrupted`. | The copies on the target, then run the backup again. |
| `site.backups.restore` | The restore reads `failed` with `outcome_unconfirmed`, its steps fail. Nothing is undone: the site may be half switched. | The site and its files, then the backup list. The executor still refuses a new restore while it holds an earlier one it did not settle (`earlier_restore_unsettled`). |
| `site.backups.download` | The archive fails as `interrupted` and is no longer offered. | Nothing; ask for the archive again. |
| `panel.backups.create` | The copies and the outcome of the panel backup fail as `interrupted`. The dump file `<operation id>.dump` is left on the server. | The target for a copy. The next start of the API removes the dump of an operation that is no longer active; to remove it earlier, delete that file by hand. |
| `service.deploy`, `restart`, `stop` | Only the operation. The state of the service stays the one it was last observed in. | The state of the service on the site page and its container on the host. |
| `host.job` | Only the operation. | The job on the host itself: it may still run, and nothing reads it after the unlock. |
| `host.maintenance`, `host.security`, `panel.container.*`, `site.domains`, `site.files.*`, `site.wordpress.inspect` | Only the operation; they have no resource row to settle. | What the action was meant to do, on the host. |

## Refused: the WordPress import

`site.wordpress.import` is not closed by the unlock. The command prints a sentence and writes nothing: the operation
stays `unknown` and keeps the lock of the site. An import leaves its files, its database tables and the lock that
closes the site as they are, and only someone who looks at them can settle them; the unlock cannot, because the undo
of an import talks to the executor. It also leaves the operation to the import's own recovery, which closes it with the
outcome `unconfirmed` and the operation `failed` with `OPERATION_AMBIGUOUS` after 30 minutes of answers it cannot read,
or as soon as the executor answers.

What you settle by hand is the site, not the operation: files, database tables and the lock, as
`docs/architecture/adr/0024-wordpress-import.md` §4.26 lists them (a copy first, then the database, the files, the two
saved files that remove the lock). There is no unlock path for the operation itself: until the recovery closes it, the
site stays locked for other actions.

## Check afterwards

```bash
cd / && sudo -u postgres psql -X -d hosting_panel -c \
  "select id, status, error_code from operations where id = '<id>'"
cd / && sudo -u postgres psql -X -d hosting_panel -c \
  "select timestamp, details from audit_events where action = 'breakglass.operation.unlock' order by timestamp desc limit 3"
```
