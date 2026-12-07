# Runbook — Application stacks

Operator procedures for application stacks (`ADR-0035`). Design record:
`docs/architecture/adr/0035-application-stacks.md`. Acceptance evidence and what is still pending:
`docs/security/hcp-spec-005-acceptance-report.md`. The routing options of a stack's addresses (`ADR-0037`,
`docs/architecture/adr/0037-application-routing-options.md`) are procedure 10. Backup and restore of an application
(`ADR-0038`): `docs/architecture/adr/0038-application-backups.md`. Databases and the private links between a database
and an application (`ADR-0039`, `docs/architecture/adr/0039-application-databases.md`) are in procedure 12.
Images from a registry that asks for a login (`ADR-0036` §8.12) are procedure 22.
The application's own address, which a template reads as `HP_APP_HOST` and `HP_APP_URL` (`ADR-0036` §8.13, `ADR-0037` R14), is procedure 23.
An application that is down, left stopped, or whose address's certificate fails raises an alert: procedure 24.
The files of an application's volume, for a server administrator (`ADR-0045`,
`docs/architecture/adr/0045-application-file-manager.md`), are procedure 25, with its check on a real Docker.

`<stackId>` is the id in the address of the application page (`/apps/<stackId>`, it starts with `stk_`);
`<componentKey>` and `<volumeKey>` are the names the template gives a component and a volume. The database commands
below only read; run them as written:

```bash
cd / && sudo -u postgres psql -X -d hosting_panel -c "<query>"
```

## Scope and limits (read first)

- **Two of the four capability flags are on.** `applicationTemplatesAvailable` and `applicationStacksAvailable` are
  `true` on a server (runtime backend `linux-systemd`) and `false` on the other backends; `stackPublicPortsAvailable`
  and `gitBuildsAvailable` are `false` everywhere (`ADR-0036` §2.10). They follow the runtime backend in code
  (`packages/contracts/src/resources.ts`, `apps/api/src/app-stacks/app-feature-gate.ts`); no environment variable or
  option changes them. Where a flag is `false`, the routes behind it answer `NOT_SUPPORTED` (reason
  `STACK_UNSUPPORTED_FEATURE`). Release `0.9.0` has all four `false`: there nobody can create, start, stop or delete
  a stack from the panel, and the procedures below do not apply.
- **First release scope:** images only (no build, no Git), Dedicated allocations only, HTTP ingress only, Let's Encrypt
  (ACME) certificates only for stack domains, no public TCP/UDP port. An application's data is backed up only when
  someone creates a backup from its page (procedure 11), or while the nightly switch of that application is on (off until
  someone turns it on; procedure 11 step 10).
- **Who acts on a stack:** a customer owner or a hosting administrator of the organisation (permissions `app.read`,
  `app.create`, `app.update`, `app.control`, `app.delete`). The server administrator's console has the template catalog
  (**Modelli**, kind «Applicazione multi-servizio») and the list of every stack in **Applicazioni**. A row opens the
  stack's page, where the administrator reads a component's logs, opens a terminal in it and recreates it (procedures
  13, 14 and 13a, `ADR-0041`). The administrator cannot start, stop, change or delete a customer's stack from that page,
  and recreating one component is the only change it makes to it; collaborators and support access have no stack
  permission.
- **Never run `docker rm`, `docker volume rm`, `docker network rm` or any `prune` on a stack's objects by hand**, except
  where a step below says so. The panel owns them; removing one by hand leaves the panel's view wrong.
- **Stack data is in no backup unless someone creates one or turns on the nightly switch.** The site and panel backups
  (S3 or local) do not include stacks or their volumes. A customer owner or a hosting administrator of the organisation
  creates a backup of one application from its page (procedure 11, `ADR-0038`), or switches its nightly backup on
  (procedure 11 step 10); no application is saved at night until someone does.
- **Known limits** (`ADR-0035` §4): manual TLS certificates are not available on stack domains; the downgrade gate does
  not see the retained volumes of deleted stacks; after a forced downgrade the stack containers keep running without
  management; the panel console (`hp-web`, tcp 3000) is reachable from every Docker bridge, stack networks included, and
  is protected by its session only; a new image digest needs a new template version; after a host reboot the components
  that read a secret file stay broken until someone restarts them (procedure 8); volumes have no size limit; a server
  reboot, the metadata drop on a real cloud VM and an ACME issuance on a real hostname were not proven on the build
  machine.

## 1. See a stack's real state

1. In the panel: the application page (`/apps/<stackId>`) shows the status (the list shows the same one), each component's health with the time of
   the last check, the domains, the history of every action with its reason, and each component's log (the last 1 to
   500 lines, secret values masked). A health observation older than 5 minutes reads as `unknown`, except the `stopped`
   reading of an application stored as `stopped`: its components keep reading `stopped` however long ago it was stopped,
   with the time of that last check beside it. A running component whose command health check has not finished its first
   run reads `unknown` too, for as long as that check takes (up to 50 seconds, and again after each restart of the
   executor, for example a panel update): no trouble is counted and no alert raised, and the address that points to it
   stays published meanwhile (issue #377). One exception: when the application's web addresses change during that
   first run, the new routes leave that target out until its check passes, and putting it back can then wait up to
   5 minutes. A check that fails, or a container that restarts again and again, is not `unknown`: its address is
   withdrawn.
2. The server administrator sees every live stack in **Applicazioni** (customer, template and version, status, web
   address; at most 200, read-only) and the stacks of one template in **Modelli** › the template › its usage list
   (organisation, name, version, status). The status of a row is the one the application page shows: for a `running` or
   `degraded` application it follows the health of its components, so a crashed one reads `failed` and a missing or
   old reading `unknown`, while the `status` column below is the stored one. All live stacks:
   ```bash
   cd / && sudo -u postgres psql -X -d hosting_panel -c "select id, organization_id, name, status from app_stacks where deleted_at is null order by organization_id, name"
   ```
3. What Docker has for one stack (read-only):
   ```bash
   sudo docker ps -a --filter label=io.hostingpanel.stack_id=<stackId> --format '{{.Names}}\t{{.Status}}'
   sudo docker network ls --filter label=io.hostingpanel.stack_id=<stackId>
   sudo docker volume ls --filter label=io.hostingpanel.stack_id=<stackId>
   sudo ls -l /var/lib/hosting-panel/ingress/dynamic/app_<stackId>.yml
   ```
   Names: containers `hp_app_<stackId>_<componentKey>`, private network `hp_appnet_<stackId>`, edge network
   `hp_appedge_<stackId>` (only when the stack has a web address), volumes `hp_appvol_<stackId>_<volumeKey>`, route file
   `app_<stackId>.yml`.
4. The addresses of the networks (issue #99, ADR-0044). The four networks of a site or an application, `hp_site_<id>_net`,
   `hp_edge_<id>_net`, `hp_appnet_<stackId>` and `hp_appedge_<stackId>`, are created with an explicit small subnet of the
   range `172.16.0.0/16`: a `/28` (13 usable addresses), except `hp_appnet_<stackId>`, which takes a `/27` (29 usable
   addresses: up to 8 components, up to 4 linked databases and the gateway). The executor takes the first aligned block
   that no listed network overlaps. The platform's own networks (the ingress network above all) stay on Docker's default
   pools, and a network that already existed keeps the subnet it has: nothing is recreated. The blocks in use
   (read-only):
   ```bash
   sudo docker network ls -q | xargs sudo docker network inspect -f '{{.Name}} {{range .IPAM.Config}}{{.Subnet}} {{end}}' | grep ' 172\.16\.'
   ```
   The range holds 4096 blocks of `/28` (a site takes 2, an application takes 3: a `/27` and a `/28`), which is room for
   about 2000 sites. A VPN, a LAN or a network of the host that uses an address inside `172.16.0.0/16` does not appear
   in that list, and Docker itself does not refuse a block that covers it (it checks an explicit subnet only against
   its own networks). So the executor reads the routing table of the host (`/proc/net/route`, a file read) before it
   picks a block and skips every block that overlaps a route, except the default route, a route shorter than `/8` (a
   VPN that takes all traffic splits the default route into `0.0.0.0/1` and `128.0.0.0/1`) and a route that Docker
   made for one of its own networks. When the file cannot be read, or a line of it is not a route, it picks as it did
   before for that file or line and writes one line to its log (`host_routes_unreadable` or `host_routes_malformed`,
   without the path or the line); the read never stops a deploy. A block that Docker refuses as overlapping (another
   network created at the same moment) is replaced by the next one, up to 8 times. A route that covers the whole range
   (a LAN, VPN or VPC route such as `172.16.0.0/12`, `172.16.0.0/16` or `172.0.0.0/8`) does not make it full: when the
   routes alone leave no free block, the executor creates the network as it did before the range existed, with no
   subnet, and Docker picks one of its own pools, which avoids the host's routes itself (a `/16` or `/20` of Docker's
   pools, and a network outside `172.16.0.0/12` when Docker falls back to `192.168.0.0/16`). The executor then writes
   one line to its log, once per start (`network_range_routed_fallback`, no address, route or name), and that network
   takes a pool of Docker's like any network made before.

## 2. A stack or an operation is unknown

1. **What it means.** The API sent a step to the executor and lost the answer (a timeout after the connection, problem
   `OPERATION_AMBIGUOUS`), or the operation's lease ran out. An answer the panel could not read after a change was
   sent (a success answer that is not JSON or not of the expected shape, or a server error without the error
   envelope) counts as lost too. The operation and the stack become `unknown` (a delete in doubt stays `deleting`).
   The operation keeps its lock, so every new action on that stack is refused until it settles. A client error
   (`4xx`) the panel could not read is not a lost answer: the operation fails as after any other refusal.
   While the operation is `unknown`, its running steps and its error message hold one fixed sentence ("The result of
   this action is being checked."), the same for an application, a site and a service; the executor's own text is in
   the `operation.ambiguous` audit row and in the `last_error` of the operation's outbox event.
2. **What the panel does.** On every outbox poll and at every API start, recovery reads the stack's state from the
   executor once (a `GET`) and settles the operation from what it sees. It never continues or repeats the action
   (`HARNESS.md`, `TH-08`):
   - deploy, upgrade, rollback, start, restart: every component of the plan exists with the plan's hash → `running` or
     `degraded` (`failed` if an essential component is not healthy); if instead the previous revision is still the one
     running, the operation fails (`OPERATION_INTERRUPTED`) and the stack keeps the status of that revision (an upgrade
     or a rollback whose create step never started also goes back to the version, settings and quota its request
     replaced); otherwise the stack is `failed` with `OPERATION_INTERRUPTED`. A deploy, upgrade or rollback of a stopped
     application whose create step never started leaves it `stopped` whichever of these it reads, once a version of it
     was installed (it has an applied revision); one never installed ends `failed`;
   - route refresh (the panel's own `stack.deploy`, no user, which only changes routes): done when the routes seen are
     today's addresses of the healthy targets, otherwise it fails with `OPERATION_INTERRUPTED`; the stack is `running`
     when it is done and every component is healthy, otherwise `degraded`, never `failed`; a later route refresh
     rewrites the routes (ten minutes later when this one failed);
   - stop: a component still running → `degraded`; none → `stopped`;
   - delete: no container, network or route file left (and no volume, when the data was to be destroyed) → `deleted`;
     otherwise `delete_failed`.

   If the executor cannot be read, the operation stays `unknown` and the next pass tries again.
   The audit row recovery writes for an operation it ends (`operation.recovered.succeeded`, `.failed` or `.unconfirmed`)
   is part of the transaction that ends it, as is the `operation.ambiguous` row with the move to `unknown`: a row that
   cannot be written leaves the operation as it was, and a later pass ends it (issue #427).
3. **If it stays `unknown`.** Check the executor and the API, then look at their logs:
   ```bash
   systemctl status hp-docker-executor hp-api
   sudo journalctl -u hp-docker-executor -u hp-api --since "1 hour ago"
   ```
   When the executor is back, the next pass settles it. `sudo systemctl restart hp-api` runs recovery at once. A
   recovery that throws leaves one line in the `hp-api` journal, `operation_recovery_failed` with the kind, the
   operation id and the error code, and a pass that fails as a whole leaves `outbox_pass_failed` with the pass and the
   code (never the text of the error). Each is written again when its code changes, a failed pass also after a pass
   that worked, and both after the API restarts (`sudo journalctl -u hp-api | grep -E
   'operation_recovery_failed|outbox_pass_failed'`). An executor that is down leaves no line: recovery waits for it
   without failing.

   If instead the executor answers but its answer cannot be read, or the read fails in another way waiting does not
   cure, for 30 minutes in a row, recovery closes the operation itself (issue #183). It ends `failed` with
   `OPERATION_AMBIGUOUS`, its line in the history reads "The outcome could not be confirmed", and the audit log holds
   one `operation.recovered.unconfirmed` row with the minutes waited and the kind of failure. An action on the
   containers leaves the stack `unknown`; a delete leaves it `delete_failed`, whose only action is **Elimina
   l'applicazione** again (it removes whatever is left, and passes over what is already gone); a backup, restore or
   task leaves its copies, restore or run interrupted and starts nothing. Nothing was sent to the executor again:
   check the components on the application page (and the containers on the host) before anyone acts again. An
   executor that cannot be reached, or that answers `OPERATION_AMBIGUOUS` or `RESOURCE_LOCKED`, never closes an
   operation this way, and an API restart starts the 30 minutes again. The executor also answers
   `DOCKER_ENGINE_UNAVAILABLE` when Docker gives any answer other than success, or data the executor cannot read:
   then the operation stays `unknown` with no end (its history line reads «Da verificare», and after 15 minutes the
   admin **Stato** page shows the `operation_unknown` alert), and only the hand unlock below ends it. To close it
   earlier, `sudo hp-break-glass unlock --operation-id <id> --reason "<reason>"` closes it by hand as the recovery does
   when it gives up (issue #201): `failed` with `OPERATION_AMBIGUOUS`, the deployment failed, the stack `unknown` (a
   delete: `delete_failed`; a delete that had already committed stays `deleted` with its deployment closed) and a backup, restore or task interrupted, in one transaction, with nothing sent to the
   executor. What it writes for every kind of operation, and what to check afterwards, is in
   `docs/runbooks/break-glass-unlock.md`.
4. **When to retry.** Only after the operation has settled (its line in the history no longer reads «Da verificare»):
   then the customer acts again from the application page with the status it shows. A stack can also read `unknown`
   with no open operation (an interrupted stop, repaired at API start): then **Avvia**, **Arresta**, **Riavvia**,
   **Reinstalla** and delete are all allowed.

   The page enables only the buttons that the stored status, the stack's lock and the reader's permissions allow at
   that moment: `allowedActions` of `GET /v1/organizations/<orgId>/app-stacks/<stackId>`, never the status shown. It
   covers the backup and the restore of the **Backup** section too. While an operation holds the stack the list is
   empty. A run of a task that waits for its turn does not change the list (the page follows it and every action stays
   offered); once it runs it holds the stack like any operation. An enabled button can still be refused for a reason of its own, and the page shows that refusal: a database
   that applications still use, the hourly limit of backups and restores, a plan that no longer validates, or what the
   **Backup** section already names (backups not available on this server, no destination, no data). Two cases read
   differently on the page than in the database:
   - **A component crashed.** The page reads «Non riuscita» (`failed`) while the stored status stays `running` or
     `degraded`: **Avvia** stays disabled and **Riavvia** brings the application back (it restarts every component, and
     a stopped or crashed one starts again).
   - **«Esito da verificare» with no operation in doubt.** The panel has no fresh reading of the components (none in the
     last 5 minutes, or the last one failed; `outcomeUnknown` is `false` in the detail): the page says the state could
     not be read lately and offers the actions of the stored status. Check the executor (procedure 2 step 3); the next
     good reading puts the status back.
5. **A stack in `failed`.** The history on the application page names the reason (the stable code is the `problem` of
   `GET /v1/organizations/<orgId>/app-stacks/<stackId>/deployments`):
   - `STACK_SECRET_MISSING`: set the value in **Valori riservati**, then **Reinstalla**;
   - `STACK_HEALTH_TIMEOUT`: read the component logs, fix the cause, then **Riavvia** or **Reinstalla**;
   - `STACK_IMAGE_NOT_ALLOWED`, `STACK_TEMPLATE_INVALID`: the template is at fault; the administrator publishes a fixed
     version and the customer upgrades;
   - `STACK_IMAGE_VOLUME_UNCOVERED`: the template is at fault, see the paragraph below;
   - `STACK_BUSY`: the executor refused the action because a task, a backup, a restore or another change of the
     application was running (the operation ends with `RESOURCE_LOCKED`, and the status stays as it was). A stop refused
     for this reason after the web addresses were withdrawn publishes them again at once, so the application keeps
     answering and is not marked `degraded` (issue #324); only when that publishing fails too is it `degraded`, as for
     any failed stop. A delete refused for this reason ends `delete_failed`, and unlike the other actions it may have
     changed something: refused at its stop it has already withdrawn the web addresses, refused at its removal (a backup
     holds the application) it has already stopped it, so the application may be stopped or unreachable; the sentence
     the customer reads says so (issue #324). Wait for the other work to finish, then repeat the action: asking for the
     delete again finishes it;
   - `STACK_NAMESPACE_CONFLICT`, `STACK_IMAGE_DIGEST_MISMATCH`, `STACK_PLAN_HASH_MISMATCH` (issue #325): the executor
     refused the action as a policy denial (the operation ends with `HOST_POLICY_DENIED`, as it did before) and the
     customer is told to contact the server administrator; before this change all three read as «the software is not
     allowed». Nothing the customer does fixes them, and repeating the action does not either. The executor does not log
     a refusal, so the administrator reads the problem on the deployment of the history (with the operation id and the
     kind of action) and looks at the server: for `STACK_NAMESPACE_CONFLICT`, an object on the server (a container, a
     network or a volume) uses the name or the `io.hostingpanel.stack_id` label of the application, or a private network
     is still used by another container
     (procedure 2 step 3 lists what carries the label; remove or rename what is not the application's); for
     `STACK_IMAGE_DIGEST_MISMATCH`, the software the server holds under the pinned reference is not the one the
     template pins (pull it again, or republish the template with the right fingerprint); for
     `STACK_PLAN_HASH_MISMATCH`, the plan that reached the executor does not match its own hash, which is a fault of the
     panel or of the connection between the two, not of the application: report it with the operation id.
     A delete refused this way is not «not done»: refused at its stop it has withdrawn the web addresses, refused at its
     removal it has stopped the application, and refused at a private network (`STACK_NAMESPACE_CONFLICT` above) it has
     already removed the containers, so it ends `delete_failed` and the customer reads that the application may already
     be stopped or unreachable and that asking for the delete again finishes it, once the administrator has fixed the
     cause (issue #325). `STACK_SAFETY_REFUSED` below reads the same way for a delete.
   - `STACK_SAFETY_REFUSED` (issue #335): the executor refused the action with `HOST_POLICY_DENIED` and sent no reason,
     which is what its own safety checks do. There are three: the check that every body it creates keeps the hardening
     it requires, the check of the names and identifiers it uses, and the check of the web addresses it publishes
     (a hostname or a redirect that is unsafe or reserved, a certificate source it does not accept). Before this change
     such a refusal read as `STACK_IMAGE_NOT_ALLOWED`, «software this server does not allow», which sent the customer and
     the administrator looking at the software's list for a fault that is not there; `STACK_IMAGE_NOT_ALLOWED` is now
     only the refusal of the software itself, which the executor sends with its reason. The operation still ends with
     `HOST_POLICY_DENIED` (the HTTP status is the same), nothing was changed (a delete refused at its stop or its removal
     is the exception, see above), and the customer is told that the server refused the change and to contact the
     administrator; repeating the action does not help. The executor does not log a refusal and does not tell the panel
     which of the three checks refused, so there is no journal line to read. What
     the administrator can see is the operation's problem (`STACK_SAFETY_REFUSED` on the deployment of the history, with
     the operation id and the kind of action) and what the checks judge: the names, keys and web addresses of the
     application's template version and the compose file it was imported from. Look there for a name or key that is
     malformed, or for a hostname or redirect that is reserved or not a valid hostname; when the template and the web
     addresses are in order, the body of a component broke a hardening rule, which is a fault of the executor itself.
     None of these is something the customer did: report it with the operation id.
   - `STACK_NETWORK_RANGE_FULL` (issue #99, ADR-0044): the executor found no free block left in `172.16.0.0/16` for a new
     network, even when the routes of the host are ignored, so Docker's own networks fill it (or Docker refused eight
     blocks in a row as overlapping with something the network list does not show).
     The operation ends with `HOST_POLICY_DENIED` (a site that is being made, restored or updated carries the same reason
     and a public message that says the server has no room left), nothing was changed by the refused step, and the
     customer is told that the server has no room left for another application or site and to contact the
     administrator; repeating the action does not help until room is made. The administrator lists the blocks in use
     (procedure 1 step 4): a range this full means about 2000 sites, so first look for networks that nothing uses any
     more (a deleted application or site that left a network behind: procedure 1 step 3 lists what carries the label;
     remove only what is not an object of the panel's, by the rules at the top). A VPN, a LAN or a host network that
     covers part of `172.16.0.0/16` takes its blocks away (the executor skips every block that overlaps such a route,
     as Docker would not refuse it), but it does not make the range full: when a route covers all of it, the networks
     are made with no subnet and the log line `network_range_routed_fallback` says so (procedure 1 step 4); the log
     also says when the executor could not read the routing table of the host. The way out of a range that is really full is to move the host to another one with `default-address-pools`
     in `/etc/docker/daemon.json` (it needs a restart of Docker, so it is the administrator's choice, never the panel's);
     the range of the panel is a constant of the executor and changing it needs a release.
   - `STACK_IMAGE_MISSING` (issue #352): the administrator recreated a component (procedure 13a) and the software of
     that component is no longer on this server (an image removed by hand or by a `docker image prune`). A recreation
     never downloads, so the executor refused it at the check of the image, before anything was changed: the container
     that ran is still there and runs. The operation ends with `HOST_POLICY_DENIED` and the customer, who sees the
     application as it was, is told that the software is not on this server and to contact the administrator;
     repeating the action does not help. The administrator reads the problem on the deployment of the history (with
     the operation id and the kind of action), puts the image back with the pinned reference of the template
     (`sudo docker pull <image>@sha256:<digest>`, the image of the component as pinned in the template version), and
     presses **Ricrea** again. A deploy or an upgrade downloads the software first, as a step of its own, so it ends with a download problem instead.
   - `DOCKER_ENGINE_UNAVAILABLE`, `OPERATION_INTERRUPTED`: the action was cut (Docker, the executor, an API restart or a
     restore); check procedure 2 step 3, then **Riavvia** or **Reinstalla**.

   **`STACK_IMAGE_VOLUME_UNCOVERED` (issue #98).** A software image can declare a folder (`VOLUME` in its build file) that
   Docker backs with a hidden volume nobody named, outside the volumes the panel lists, backs up and restores. The executor
   refuses, at the download step and before anything is created, an image that declares a folder when some component
   using it has no volume mounted at exactly that folder (a volume at a parent, inside it, a temporary area or a secret
   file does not count). The customer sees that the software keeps data in a folder the application does not declare; the
   operation fails with `HOST_POLICY_DENIED` and the status rules below apply. The folder is not named to the customer;
   the administrator reads it on the server:
   `docker image inspect --format '{{json .Config.Volumes}}' <image>` (the image of the component, as pinned by digest in
   the template). The fix is a new template version that gives each folder listed a volume whose `containerPath` is
   exactly that folder, which the customer then upgrades to. What an earlier container wrote to the hidden area is not
   carried over to the new volume: the template author decides whether that data matters before publishing. A folder the
   image declares at or under `/run` or `/tmp`, or at another path a volume may not use, cannot be covered: the panel
   cannot run that image, and the template needs another one.

   An upgrade or a rollback that fails before its components are created (download, preparation, or a create the
   executor refuses before it removes or creates anything) goes back to what its
   request replaced: the version, settings, components and quota asked for before that request (usually those of the
   version installed, but not after a change that failed past create, nor on an application never installed), the
   upgrade on offer again, and the failed attempt in the history. Not so when a web address or one of its paths was
   meanwhile pointed at a part only the new version has: the new version stays the one asked for and **Reinstalla**
   installs it. One that fails later leaves the stack `failed`: the page and the list show the version still installed
   and the page says which one was not (while they differ, the status shown follows the components of the installed
   one); **Reinstalla** tries that one again, the way back reinstalls the previous one. The way back only offers a
   version that ran (an install, upgrade or rollback of it succeeded, or failed only at publishing its routes once its
   components were healthy), never a failed attempt. A start of a stopped application refused before anything is
   touched leaves it `stopped`, and so does a reinstall, upgrade or rollback of it refused before its components are
   created once a version of it was installed, an upgrade or a rollback going back as above (when it does not, the new
   version stays the one asked for, as after a reinstall with new settings); one never installed ends `failed`, as no
   version of it is there to start; any other start or restart refused that way takes the status the containers show (so
   does the start that follows a backup or a restore, which then ends `failed`: the panel stopped it, not the customer);
   the history names the reason.

   **A version that adds a required private value** the customer types (issue #89): the update dialog asks for it under
   the template's label, and the update request carries it. It is stored as version 1 of an ordinary private value in
   the transaction that queues the update, and never shown again; **Valori riservati** lists it as set from then on and
   replaces it as usual. An update without it is refused at the request, next to its field (`STACK_SECRET_MISSING`,
   field `secrets.<key>`); an optional value, which is set among the private values after the update, is refused with
   `secret_not_needed`, also when the application has one already. An update taken back before create keeps the value,
   and the next attempt does not ask for it: a dialog still open on the older review that sends it is answered
   `plan_changed` and shows the review again, without the field. Only a value the new version requires and the
   application has is answered `plan_changed`: no review asks for any other. A value over 4096 UTF-8 bytes read from an environment variable, or over 24576 for any other, is refused
   with `value_too_long` next to its field. Such values are not held to the limit of 10 new versions an
   hour when they are stored (one per key, ever), and count in that hour afterwards like any value the customer sets.
   The audit names each key and its version (`app.stack.secret.rotate`). The keys a stack has, never the values:
   ```bash
   cd / && sudo -u postgres psql -X -d hosting_panel -c "select parameter_key, version, created_at from app_stack_secrets where stack_id = '<stackId>' order by parameter_key, version"
   ```

   **Reinstalla** (`stack.deploy`) recreates what differs from the plan; **Avvia** only starts components that exist.
   At API start, and, while the API runs, once a minute for a stack no request has changed for five minutes, a stack
   left busy without an active operation becomes `failed` (`delete_failed` when it was deleting, `unknown` when it was
   stopping).

## 3. Delete a stack, keep or destroy its data

1. The customer deletes from the application page: they type the stack's name again; the data is destroyed only when
   they also tick the separate box **Elimina anche i dati dell'applicazione**. Without it, every volume stays on the
   server with status `retained`.
2. **`delete_failed`.** The delete stopped before the end; the history names the reason (for example
   `STACK_VOLUME_IN_USE`: a volume to destroy was still in use). The only action allowed is a new delete from the
   panel; the box of the new request decides again what happens to the data.
3. **Remove a retained volume later** (server administrator, only when the data is surely not needed):
   ```bash
   cd / && sudo -u postgres psql -X -d hosting_panel -c "select v.stack_id, v.volume_key, s.status from app_stack_volumes v join app_stacks s on s.id = v.stack_id where v.status = 'retained'"
   sudo docker ps -a --filter volume=hp_appvol_<stackId>_<volumeKey>
   sudo docker volume rm hp_appvol_<stackId>_<volumeKey>
   ```
   Remove only a volume whose stack is `deleted` and that no container uses (the second command lists nothing). Use the
   exact name, never `-f`, never a filter or `prune`. The volume row keeps saying `retained`; nothing reads it again.
4. **A removed customer's retained data.** Removing a customer (`ADR-0025` §2.6) deletes the rows of its deleted
   applications, except those that still have a `retained` volume: the application row (still `deleted`, nobody sees
   it), its volume rows, its secret versions, its revisions and its deployment history stay, because the volume is
   still on the server. The query of step 3 still finds such a volume, with the stack status `deleted`; the volume is
   removed with the commands of step 3, by hand, under the same conditions.

## 4. Downgrade while stacks exist

1. `sudo hp-update --version <older> --allow-downgrade` exits with **code 8** when the target release's `RELEASE.json`
   does not list the feature `app-stacks` and a stack that is not deleted exists (drafts included), whatever its format.
   A release below `0.10.0` counts as not listing it: every `0.9` release lists `app-stacks` but has the stacks switched
   off on every backend. A `psql` error also counts as a refusal. `--dry-run` does not run this check. See what blocks:
   ```bash
   cd / && sudo -u postgres psql -X -d hosting_panel -c "select id, organization_id, name, status from app_stacks where deleted_at is null"
   ```
2. **To go back without forcing:** delete those stacks from the panel (procedure 3; the data volumes stay unless the box
   is ticked), while the flags are still on, then run the downgrade again. Or keep the current release.
3. **To go ahead knowingly:**
   ```bash
   sudo hp-update --version <older> --allow-downgrade --allow-feature-loss
   ```
   The older release has no code for stacks: their containers keep running without management (no health, no
   restart, no route change), and their volumes stay on the server. Upgrading again brings the panel's view back.
4. The gate does not count the retained volumes of deleted stacks: they stay on disk and the older release ignores
   them. Remove them by hand (procedure 3) only if the data is not needed.
5. The automatic rollback of a failed update stays ungated: migrations `0025`–`0028`, `0030`, `0032`, `0033` and `0034` are
   additive.
6. **Extended format (`app-format-v2`, `ADR-0036`).** A target release from `0.10.0` on that lists `app-stacks` but not
   `app-format-v2` knows the stacks but cannot read a plan of the extended template format (`HCP-STACK/v2`): the same
   command exits with **code 8** while a stack that is not deleted is on a template version of that format, or keeps a
   revision written in it. Stacks of the first format do not block this feature (a database application blocks
   another one, step 9), and neither does a template of the extended format that no stack uses (the built-in
   WordPress template is such a row on every panel). A `0.9` release also lists `app-stacks` without
   `app-format-v2`, but step 1 applies to it: every stack blocks. See what blocks:
   ```bash
   cd / && sudo -u postgres psql -X -d hosting_panel -c "select s.id, s.organization_id, s.name, s.status from app_stacks s where s.deleted_at is null and (exists (select 1 from app_template_versions v where v.id = s.template_version_id and v.spec_version >= 2) or exists (select 1 from app_stack_revisions r where r.stack_id = s.id and r.plan->>'schemaVersion' <> '1'))"
   ```
   To go back without forcing, delete those stacks only (step 2); `--allow-feature-loss` works as in step 3, and the
   older release then fails to read those stacks until the panel is upgraded again.
7. **Routing options (`ADR-0037`).** The same command also exits with **code 8** when the target release does not
   list the feature `app-routing-options` and an address redirects, is protected by a password or has a path rule.
   Compression alone does not count. See what blocks:
   ```bash
   cd / && sudo -u postgres psql -X -d hosting_panel -c "select stack_id, hostname, redirect_to_domain_id is not null as redirects, access_username is not null as protected, jsonb_array_length(path_routes) as paths from app_stack_domains where redirect_to_domain_id is not null or access_username is not null or path_routes <> '[]'::jsonb"
   ```
   To go back without forcing: switch those options off on each address (procedure 10). With `--allow-feature-loss`
   an older release that still manages the stacks writes the route files without the options at its next route
   refresh: **a protected address becomes public**, a redirecting address serves the application and the path rules
   stop. The rows keep the options; after upgrading again they apply at the next route refresh.
8. **Backups of applications.** The same command exits with **code 8** also when the target release does not list the
   feature `app-stack-backups` and a row exists in `app_stack_backups`, whatever its status and also when its
   application is deleted. See what blocks:
   ```bash
   cd / && sudo -u postgres psql -X -d hosting_panel -c "select b.id, b.stack_id, b.kind, b.status, b.started_at, s.status as application from app_stack_backups b left join app_stacks s on s.id = b.stack_id order by b.started_at"
   ```
   No command of the panel deletes a backup; a row goes only with the nightly clean-up (procedure 11 step 7). An
   application that exists keeps its newest good backups whatever their age, so this check holds as long as that
   application lives: to go back without forcing, delete the application (procedure 3) and wait for the retention
   period, or keep the current release. With `--allow-feature-loss` the older release has no code for these backups: it
   does not list, restore or remove them. Their rows stay in the database and their copies on the destinations, and
   the database still refuses to delete a destination that holds one.
9. The databases (procedure 12) are a feature of their own, `app-stack-links`: the same command exits with **code 8**
   while a row exists in `app_stack_links`, whatever its state, or while an application that is not deleted is on a
   template of the category `database` (MariaDB, PostgreSQL, Valkey), linked or not, and the target release does not
   list that feature. A release without databases has no image row for MariaDB or PostgreSQL: its executor refuses the
   plan of such an application (`STACK_IMAGE_NOT_ALLOWED`) when it next starts or restarts a component, so after a stop,
   a backup or a restart the database does not start again.
   See what blocks, the links first and then the databases:
   ```bash
   cd / && sudo -u postgres psql -X -d hosting_panel -c "select id, consumer_stack_id, provider_stack_id, state from app_stack_links"
   cd / && sudo -u postgres psql -X -d hosting_panel -c "select s.id, s.organization_id, s.name, s.status, t.slug from app_stacks s join app_template_versions v on v.id = s.template_version_id join app_templates t on t.id = v.template_id where s.deleted_at is null and t.category = 'database'"
   ```
   To go back without forcing: the customer presses **Scollega** on each link, and the first query lists nothing once the
   server has confirmed; the database applications are deleted (procedure 3; the data volumes stay unless the box is
   ticked), and the second query lists nothing. With `--allow-feature-loss` the older release does not know the links
   or the databases: a database stays attached only until its container is replaced, nothing attaches it again, and
   an application cannot be deleted while a running database is still attached to its private network
   (`STACK_NAMESPACE_CONFLICT`); a database that is stopped or restarted does not start again until the panel is
   upgraded.
10. **Addresses being removed (issue #112).** Before installing an older release, wait until no address is being
    removed (the query in procedure 10, step 1 lists none): an older release reads such an address as a live one and
    publishes it again. No gate checks it. The state normally lasts one route refresh (about a minute, ten after a
    failed one); while the application is `failed` (a start, a restart or a change of version that did not pass
    leaves the route file as it was), or after a stop that failed before it withdrew the routes, the routes are not
    refreshed and the address stays marked until a start, a restart, a stop or the deletion of the application
    succeeds.
11. **Health checks by a command (`app-health-exec`, `ADR-0036` §2.12).** The same command exits with **code 8** when
    the target release does not list `app-health-exec` and a template version has a service whose health check is
    `exec`, or the plan of a revision of an application that is not deleted has a component with one. The previous
    release lists `app-format-v2` and would pass that gate, but it refuses the `exec` kind: the application would lose its
    observed health, its actions would fail on a plan that release cannot read, and the template version would turn
    invalid. Procedure 21 step 6 says what blocks and the ways out.
12. **The primary address (issue #46, procedure 23).** Migration `0042` adds one column
    (`app_stack_domains.is_primary`) and one partial unique index, nothing else, so an older release keeps running on
    that schema: it never names the column, its new addresses are not marked primary, and nothing in the table
    refuses what it writes. After the older release has written addresses, the next change of the addresses by this
    release settles the mark again; until then the readers choose the primary by rule (the oldest address that does not
    redirect and is not being removed).
    **Downgrade.** `hp-update --allow-downgrade` exits with **code 8** when the target release does not list the feature
    `app-address-values` and a template version with an environment value that reads `HP_APP_HOST` or `HP_APP_URL`
    exists: an older release refuses those variables when it compiles, so every deploy, upgrade or new address of an
    application installed from such a version would be refused. Template versions are never deleted, so the only way
    back is `--allow-feature-loss`. The check reads the stored spec, where a value is decoded, not the template text,
    which may spell a name with an escape. See them:
    ```bash
    cd / && sudo -u postgres psql -X -d hosting_panel -c "select distinct v.id, t.slug, v.version_number from app_template_versions v join app_templates t on t.id = v.template_id cross join lateral jsonb_array_elements(case when jsonb_typeof(v.compiled_schema -> 'services') = 'array' then v.compiled_schema -> 'services' else '[]'::jsonb end) s(service) cross join lateral jsonb_array_elements(case when jsonb_typeof(s.service -> 'environment') = 'array' then s.service -> 'environment' else '[]'::jsonb end) e(entry) where jsonb_typeof(e.entry -> 'value') = 'string' and (strpos(e.entry ->> 'value', 'HP_APP_HOST') > 0 or strpos(e.entry ->> 'value', 'HP_APP_URL') > 0)"
    ```
    A name outside an environment value (a description, a label) is not counted; a value that holds a longer name
    starting with one of the two is, which errs on the side of refusing.
13. **A component being recreated (issue #352, procedure 13a).** Before installing an older release, wait until no
    recreation is open. No gate checks it. Release `0.19.0` does not know the kind of operation
    `stack.recreate_component`: it cancels one that is still queued, fails one it finds interrupted, and its emergency
    unlock cannot close one that stays open. The application, which the recreation had set to `updating`, is then
    repaired to `failed`, and its customer sees it failed until it is started again; if the old container had already
    been removed, the component stays down until then. See what is open (an operation is open until it is
    `succeeded`, `failed` or `cancelled`, so `unknown` counts):
    ```bash
    cd / && sudo -u postgres psql -X -d hosting_panel -c "select id, resource_id as stack_id, status, submitted_at from operations where kind = 'stack.recreate_component' and status not in ('succeeded', 'failed', 'cancelled') order by submitted_at"
    ```
    Install the older release when the query lists nothing. A row in `unknown` is settled by procedure 2 first.

## 4a. Tasks of an application (ADR-0042)

A template may declare up to eight **tasks** under `x-hp-tasks`: a command for one of its components. The customer
sees each task by its name on the application's page (section «Attività programmate»), runs it now or chooses when it
runs by itself (never, every hour, every day or every week at a whole hour, UTC). Nobody can send a command: a request
names only the key of a task, and the command is read from the template version of the **installed** revision.

1. **Declare a task** (server administrator, in the template source):
   ```yaml
   x-hp-tasks:
     - key: tidy
       label: Tidy up old notes
       description: Removes the notes deleted more than 30 days ago.
       service: app
       command: ["/app/bin/tidy", "--older-than", "30d"]
       timeoutSeconds: 120
   ```
   `command` is a list of arguments under the rules of a component's command: no argument may name a shell (`sh`,
   `bash`, `busybox`, `env`, …), and there is no placeholder (`${...}` is refused; `$$` is a literal dollar). `timeoutSeconds` is 5 to 600 (default 60). The
   component needs `/bin/sh`: the executor uses it only for its own clean-up, and a component without it answers
   «cannot run tasks» at the first run.
2. **What a run is.** The command is started directly in the component's running container, as the component's user,
   with nothing added but the environment variable `HP_TASK_RUN`. At its time limit the executor kills it and
   everything it started. One run of an application waits or runs at a time; its status does not change. The tasks of
   the whole server run one after another, so a run may wait for its turn: while it waits it does not hold the
   application (a stop, an update or a delete is accepted; its operation holds the lock `stack:<id>:task`). It takes
   the application's lock `stack:<id>` when it begins, and from then until it ends the application cannot be changed
   (`409 RESOURCE_LOCKED`); a new web address is still saved and published after the run (§10). A run that finds the application busy or stopped when its turn comes does not start
   (`not_started`, problem `busy` or `component_not_running`); a scheduled one gives its time back instead (step 4).
3. **See the runs of an application** (the last 20 per task are kept; the exit code is here and not on the page):
   ```bash
   cd / && sudo -u postgres psql -X -d hosting_panel -c "select id, task_key, run_trigger, status, problem, exit_code, requested_at, ended_at from app_stack_task_runs where stack_id = '<stack id>' order by requested_at desc limit 20"
   ```
   Do not select `output` into a ticket or a chat: it is what the command printed (secrets of the component are
   masked, anything else is not).
   A run that failed with `exit_code` 127 and no output: the program of the task is not in the component's image
   (126: it is there but cannot be executed). Fix the template; the customer sees only «non riuscita».
4. **See the schedules and the times that were skipped:**
   ```bash
   cd / && sudo -u postgres psql -X -d hosting_panel -c "select stack_id, task_key, frequency, hour_utc, weekday, served_slot_at, skipped_slot_at, skip_reason from app_stack_task_schedules order by stack_id, task_key"
   ```
   `busy` = the application was being changed or another run of it was waiting or running, `not_running` = it was
   stopped or failed, `missed` = nothing tried the time within 30 minutes (the panel was off, or the executor has no
   task calls: then the panel queues nothing). While `served_slot_at`
   is older than `skipped_slot_at` (or empty), the time is still owed and tried every minute; a scheduled run that
   could not begin leaves no row in `app_stack_task_runs` and makes its time owed again this way. After 30 minutes
   the time is given up (`served_slot_at` = `skipped_slot_at`) and never caught up. Several tasks of one application
   at the same hour run one after another; one that cannot start within 30 minutes is skipped as `busy`.
5. **A run reads «esito non noto» (`unknown`).** Two causes. The answer of the executor was lost and the executor no
   longer knows the run (it restarted), or its answer to the panel's question did not have the expected shape. Or the
   executor answered it itself: at the time limit, or when the output of the command ended with no exit code, it could
   not confirm that it had stopped the command (`journalctl -u hp-docker-executor | grep app_task_cleanup_failed`
   shows the same run), so the command may still be running; it is never called «stopped». Either way the panel never
   starts it again by itself: check the application (for the second cause, look for the process of the command in the
   component, or restart the application), then press «Esegui ora» if running it twice is safe. The run keeps what
   the command printed in the second case and nothing in the first. While the executor still knows the run, the
   application stays held and the panel asks again at every recovery pass.
6. **The executor restarted while a task was running.** At start it kills what tasks left in the components
   (`journalctl -u hp-docker-executor | grep app_task_` shows `app_task_reap_failed` or `app_task_cleanup_failed` with
   a code only when that clean-up could not finish; restart the application to be sure nothing is left).
   `app_task_cleanup_failed` after a run (not only at start) means that the executor tried to stop the command six
   times, five seconds apart, and none was confirmed, or that the component's own environment carries the mark so
   the clean-up cannot work (it is then written at once, not retried). The attempts are part of the run: the
   application stays held, and the run is answered after them, about a minute and a half after its time limit when
   the engine does not answer at all. A **slow** engine (each step answered just before its time-out) can take about
   six and a half minutes past the limit (ADR-0042, A4), longer than the panel waits: the operation then reads
   «Da verificare», the application stays refused as busy while the executor still tries, and the recovery pass
   writes the run when the executor has answered. The run reads «esito non noto» (item 5), never «stopped».
   `app_task_mark_in_component` with a `count`: that many running components carry `HP_TASK_RUN=` in their own
   environment (their image, or a container created before the rule against it). The clean-up kills nothing there and
   no task of such a component can run (its runs end not started, `unavailable`). Find the variable in the
   environment of the application's containers, then fix the image or recreate the component.
   The start-up clean-up works in four components at once and stops after 60 seconds, before the executor takes calls.
   `app_task_reap_unfinished` with a `count`: that many components were not cleaned by then; each is cleaned by the
   probe of its next run, and while a clean-up of it is still going no task of that application starts.
   `app_task_output_withheld` with `code` `DOCKER_ENGINE_UNAVAILABLE`: a run printed something and none of it was kept,
   because the private values of the component could not be read to hide them (the page tells the customer so). The
   remedy is the one of procedure 13, step 5: **Riavvia** the application; if it comes back, the customer replaces the
   private value shorter than 6 characters (not counting the characters a log line does not show) in
   **Valori riservati** and presses **Reinstalla**.
7. **Downgrade.** `hp-update --allow-downgrade` exits with **code 8** when the target release does not list the feature
   `app-tasks` and a template version that declares tasks exists: an older release refuses the source of such a version
   and cannot show the applications that use it. Template versions are never deleted, so the only way back is
   `--allow-feature-loss`. See them:
   ```bash
   cd / && sudo -u postgres psql -X -d hosting_panel -c "select v.id, t.slug, v.version_number from app_template_versions v join app_templates t on t.id = v.template_id where jsonb_array_length(coalesce(v.compiled_schema -> 'tasks', '[]'::jsonb)) > 0"
   ```
   The automatic rollback of a failed update stays ungated: migration `0031` is additive. A run queued at that moment
   is closed as failed by the older release and its row is repaired at the next upgrade.
8. The real-Docker check is `infra/linux/accept-app-tasks.mjs` (procedure 9: build first, run it alone).

## 5. Restore the panel on a new server

1. After `hp-restore-panel` (README, «Il server è perso»), the new server has no stack container, network, volume or
   route. The restore SQL (`infra/linux/hp-restore-panel.sql`) sets: open deployments `failed`
   (`OPERATION_INTERRUPTED`), components `missing`, volumes `missing`, domains back to `pending` without a certificate,
   stacks `failed` (`delete_failed` if they were deleting). Addresses being removed (issue #112) are deleted, which
   frees their names: no route file serves them on the new server. Drafts stay `draft`; revisions, parameters and
   secrets are kept. An upgrade or rollback that was in flight is taken back by the API when it starts, to the revision
   it replaced (the same code as for a request that failed before `create`), unless an address or path rule now needs a
   part only the new revision has: then it stays `failed` on the new revision and **Reinstalla** installs that one.
2. Point each stack domain's DNS to the new server; the panel checks the domains again by itself.
3. The customer presses **Reinstalla** on each stack: images are pulled again by digest (the server needs the
   registries), new **empty** volumes are created, the secret files are written from the stored values. The routes
   and the Let's Encrypt certificates come back once the stack runs.
4. **The data of the volumes does not come back with the panel.** The restored database lists the backups of each
   application, and the restore SQL closes the backups and restores that were open as failed (`interrupted`); a copy
   that had finished stays good. The copies are on the backup destinations: a local destination is on the new server
   only if its folder was brought there. Writing a backup back after a panel restore (**Reinstalla** first, then
   **Ripristina**, procedure 11) **was not tried**: `ADR-0038` leaves it out of scope. Try it on the application whose
   data matters least before relying on it.
5. A `delete_failed` stack: delete it again from the panel (procedure 3).
6. Links between a database and an application (procedure 12): the restore SQL sets every `active` link back to
   `pending`, because the new server has no container to attach. Nothing needs doing by hand: a link becomes
   `active` again by itself once the database and the application are both installed again.

## 6. Incident: a stack misbehaves

1. **Stop it.** The customer presses **Arresta** (`stack.stop`): the routes are withdrawn, the containers stop, the data
   stays. If it cannot wait for the customer, the server administrator stops the components by hand:
   ```bash
   sudo docker stop hp_app_<stackId>_<componentKey>
   ```
   Only `stop`, never `rm`. The containers stay stopped after a reboot (`unless-stopped`), the panel shows them not
   healthy and never restarts them itself; **Riavvia** starts them again. The panel's next route refresh withdraws the
   addresses whose target component is stopped and publishes them again once it reads healthy; the refresh only reads
   the stack's state and changes routes, it never starts anything. While only health changes, a stack gets at most one
   refresh every five minutes; a removed address is withdrawn on the next pass.
2. **Nobody installs it again.** In **Modelli**, open the template and switch off **Offerto ai clienti** (archive it if it is not built-in).
   Installed stacks keep running; a deploy or upgrade that needs a new revision of that template is refused
   (`STACK_TEMPLATE_UNPUBLISHED`).
3. **Logs.** The application page shows the last 1 to 500 lines per component with secret values masked. A server
   administrator reads the same masked lines without the customer (procedure 13). For more:
   `sudo docker logs --tail 500 hp_app_<stackId>_<componentKey>`; that output is **not** masked and may hold a secret
   value: never paste it into a ticket.
4. What the panel never does for a stack: the drift reconciler never restarts or recreates a stack container; a stack
   action never stops or recreates a site; a route change rewrites only `app_<stackId>.yml`.

## 7. Turn the feature off again

1. **There is no runtime switch.** On a server (runtime backend `linux-systemd`) this release turns
   `applicationTemplatesAvailable` and `applicationStacksAvailable` on in code (`appFeaturesFor`,
   `packages/contracts/src/resources.ts`); no environment variable, option or setting turns them off. What an operator
   can do instead:
   - **Stop new installations.** In **Modelli**, switch off **Offerto ai clienti** on each application template and
     archive the ones that are not built-in (procedure 6, step 2). The catalog then offers nothing to install;
     installed stacks keep running.
   - **Go back to an earlier release**, where both flags are `false` on every backend:
     `sudo hp-update --version <older> --allow-downgrade` (procedure 4). The releases below `0.10.0`, from `0.9.0`,
     list `app-stacks` in `RELEASE.json` but have both flags off, so the gate counts them as not listing it and exits
     with **code 8** while any stack that is not deleted exists, whatever its format (procedure 4, step 1); an older
     release does not list `app-stacks` and refuses the same way. From `0.10.0` on, only the features that the target
     does not list block (procedure 4, from step 6).
   - **Change the code:** a release whose `appFeaturesFor` gives `false` for `linux-systemd`.
2. If a release with the flags on is followed by one with them off (or by a downgrade), do this first: disable or
   archive the templates so nobody installs one, and ask the customers to stop or delete their stacks. Once the flags
   are off, nobody can do it from the panel (every stack route answers `NOT_SUPPORTED`).
3. Afterwards, stacks that are running keep running until they are stopped, and no data is deleted: containers,
   volumes and rows stay, and the downgrade gate still counts the stacks.

## 8. After a host reboot

1. A stack's secret files live under `/run/hosting-panel/secrets`, a tmpfs that is empty after every boot. Docker
   starts the stack containers again (`unless-stopped`) before the executor runs, so a component that reads a secret
   file finds none and fails or runs without it. Nothing repairs this by itself. A secret given in the environment
   (extended format, `ADR-0036` §2.5) is kept by Docker in the container, so a component whose secrets are all in its
   environment keeps working. Components without secrets are not affected.
2. The component logs are never shown unmasked. The executor takes the values of the environment secrets from the
   container itself (its label `io.hostingpanel.app_secret_env` names them, its environment holds them) and adds the
   values of the secret files it finds. The container itself says which secret files it was given (its binds to
   `/run/secrets/<name>`, each of which must come, read-only, from that file of the component's secret folder); when
   one of them comes from anywhere else, any other bind covers `/run/secrets`, or one of them is missing or is a
   directory (Docker recreates a missing bind source as an empty directory when it restarts the container), the
   executor refuses that component's logs, and the panel says they are not available right now (`ADR-0041` §4).
   After a reboot that is every component that has a
   secret file, until **Riavvia** writes the files again; a component whose secrets are all in its environment, or
   that has none, is read as before. The same refusal comes from a value in which the template's text does not
   separate two secrets in one way only (two secrets side by side, or that text also inside a secret) when its files
   are missing.
3. The stacks that have secrets:
   ```bash
   cd / && sudo -u postgres psql -X -d hosting_panel -c "select s.id, s.organization_id, s.name, s.status from app_stacks s where s.deleted_at is null and exists (select 1 from app_stack_secrets x where x.stack_id = s.id)"
   ```
4. On each, the customer (or a hosting administrator of the organisation) presses **Riavvia** (`stack.restart`): it
   writes the secret files again, then restarts every component. **Avvia** (`stack.start`) also repairs a component
   that has secret files and that Docker reads as restarting in a loop, or whose secret files are missing: it writes
   the files and restarts it (the answer is `restarted`). A running component with all its files, and one without
   secret files, is left as it is.

## 8a. After an update that changes how application containers are built

1. Every application container carries the label `io.hostingpanel.app_body_version`: the version of the code that
   built it (`ADR-0035` §2.10). A release that changes how containers are built for the same application (a setting,
   a label, a mount, where the secret files are) raises that version. The release that brought the label is such a
   change: every container created before it has no label and counts as older.
2. Nothing replaces a running container by itself. The update, a host reboot, **Avvia** and **Riavvia** leave every
   container as it is, with its old settings. Only the next **Reinstalla** (deploy), upgrade or return to a previous
   version of each application replaces its older containers, **once**: each one stops, is removed and is created
   again, with the short interruption a replacement has. The application's volumes and the data in them stay; what a
   container kept outside them is lost: the files it wrote in its own file system, and a folder its image declares
   that the template does not mount (issue #98). A later deploy with nothing changed replaces nothing.
3. The panel says which applications still run older containers (issue #172). Each reading of the containers records,
   per component, whether the label is the current version; an application with at least one component read as older
   shows a line on its own page that asks to reinstall it (hidden while a change runs), and the same neutral line on
   its page in the administrator's area. In the administrator's **Applicazioni** list, the button **Solo applicazioni con
   impostazioni precedenti** lists only those, across every customer (`GET /v1/admin/app-stacks?olderSettings=true`),
   and each such row carries the badge **Impostazioni precedenti**. A container that was never read, or whose reading said
   nothing, is not listed. The line goes away by itself after the next **Reinstalla**, upgrade or return to a
   previous version, once the panel has read the new containers (the reading that ends the operation). To bring an
   application to the new settings at a time that suits its customer, the customer (or a hosting administrator of the
   organisation) presses **Reinstalla** on its page. The server administrator cannot do it from the console. Its
   **Ricrea** (procedure 13a) builds the one container it replaces with the current settings too, but the line stays
   while any other component of the application is still older.
4. To see the version of each container directly on the server (an empty version is a container built before the
   label existed), which is also the way to check what the panel says:
   ```bash
   sudo docker ps -a --filter label=io.hostingpanel.role=app_component --format '{{.Names}}\t{{.Label "io.hostingpanel.app_body_version"}}'
   ```

## 9. Read the acceptance scripts' output

1. The real-Docker checks are `infra/linux/accept-app-stack-engine.mjs` (the stack engine),
   `infra/linux/accept-app-stack-http-cache.mjs` and `infra/linux/accept-app-stack-worker-storage.mjs` (the two built-in
   templates of the first format), `infra/linux/accept-app-stack-wordpress.mjs` (the built-in WordPress and MariaDB
   template of the extended format: it installs a real WordPress with two throw-away passwords, about 40 seconds when
   the images are local), `infra/linux/accept-app-stack-backups.mjs` (backup and restore of an application and the
   administrator's tar archive of a backup, `ADR-0038`), `infra/linux/accept-app-stack-databases.mjs` (the three built-in databases and their private
   links, the move of an application from version 1 of a database template to the newest, a client application that
   logs in to MariaDB and PostgreSQL by the name of the link, and a simulated host reboot),
   `infra/linux/accept-app-terminal.mjs` (the terminal in a component, `ADR-0041`; its own
   prefix is `hp_swarmtest_term_<hex>`, it creates no proxy and no edge network, and it needs the image of the
   «Lavoro periodico con archivio» template on the machine: its `preflight` step fails and names the image when it is
   missing) and `infra/linux/accept-app-files.mjs` (the files of an application's volume, `ADR-0045`, procedure 25 by
   script; its prefix is `hp_swarmtest_files_<hex>`, it pulls nothing and creates no proxy and no edge network, and it
   needs two images on the machine, the one the product gives the files helper (today the site image) and the one of
   the same template: its `preflight` step fails and says "not local" for the one that is missing). They import the
   built packages: build first (`corepack pnpm run build`), then run one at a time, never next to a test run (memory):
   ```bash
   node infra/linux/accept-app-stack-engine.mjs
   ```
   The WordPress script has a second run, for a template that comes from **Importa da Compose**: it imports the
   WordPress and MariaDB Compose file of the importer's tests and makes the same checks on the draft (three generated
   values: the database account too). The file names the versions the built-in template pins and the import is given
   the digests recorded with them, so nothing new is downloaded. With `HP_ACCEPT_REGISTRY_CASES=1` it also asks the
   public registry for the two tags through the product, a read that needs the network; without it that step is
   skipped:
   ```bash
   node infra/linux/accept-app-stack-wordpress.mjs --imported
   ```
   The built-in run is made for the newest version of the template (procedure 15); without root it ended with
   `RESULT 26/26 passed, 1 skipped` before the first address was put behind a password (`ADR-0036` §8.11: the steps
   `first-setup-needs-the-password` and `protection-removed-after-setup` add two to each total, and the first run on a
   real Engine sets the new ones). With `HP_ACCEPT_WORDPRESS_VERSION=1` it is made for version 1, where
   `address-follows-host`, `address-follows-https` and `uploads-limit` fail (`no-redirect-loop` is expected to fail
   too, so `RESULT 22/26` before those two steps): that run reproduces what version 2 fixes:
   ```bash
   HP_ACCEPT_WORDPRESS_VERSION=1 node infra/linux/accept-app-stack-wordpress.mjs
   ```
2. They are safe on a live server: they reach Docker only through their own default-deny gate socket, create and
   remove only objects whose name contains `swarmtest_<hex>` (a random value per run) or starts with the script's own
   prefix (`hp_swarmtest_<hex>` for the engine script, `hp_swarmtest_stk_<hex>` for the three template scripts: their
   throw-away proxy `<prefix>_proxy`, its network `<prefix>_ingress`, a temp folder and `/dev/shm/<prefix>-secrets`;
   the databases script uses the same prefix for a temp folder and `/dev/shm/<prefix>-secrets` only: it starts no
   proxy and creates no edge network), never prune, and clean up at the end, also on Ctrl-C.
   The executor of the server's own panel attaches its proxy to every network whose role label is `app_edge`, whoever
   created it, so every script that creates an edge network (the engine, HTTP cache and WordPress scripts) hides it:
   in Docker that label has another value, which the script's gate translates in both directions, and the server's
   proxy never joins a run's network.
   An edge network a failed run left behind has the role `app_edge_under_test` in Docker and a name that contains
   the run's `swarmtest_<hex>`. List it, then remove it by exact name (after the run's containers, item 5):
   ```bash
   sudo docker network ls --filter label=io.hostingpanel.network_role=app_edge_under_test
   sudo docker network rm <network>
   ```
   The panel's proxy never joins such a network, because it looks only for the role `app_edge`.
   The backups script uses `hp_swarmtest_<hex>` too; its job containers are named `hp_bk_op_<hex>…`, plus one
   `hp_bk_test_<16 hex>` for the destination test. It gives its application no address, so it creates no edge network.
   Its job containers carry the role of the panel's own jobs (`site_job`), and `hp-docker-executor` removes such
   containers when it starts: do not restart the executor while this script runs (the run would fail, without harm).
3. Each step prints one line: `PASS <step>`, `FAIL <step>: <reason>` or `SKIP <step>: <why>`. A step that needs root is
   skipped unless the script runs as root with `HP_ACCEPT_ROOT_CASES=1`. `INFO` lines are measurements and notes,
   never a failure. When an image the script does not pull is missing (the engine script's test image, `traefik:v3.7`
   for the template scripts, the test image or the backup tool's image for the backups script), it prints
   `SKIP … nothing was created` and exits 1. Without a build a template script and the databases script print
   `FAIL preflight: run corepack pnpm run build first`. The databases script downloads nothing: when the image of a
   built-in database is not on the server, its `preflight` step fails and names the missing images; fetch each first
   (`docker pull <repository>@sha256:<digest>`, the references are in `ADR-0039`) and run it again.
   The client application of the databases script is made from the MariaDB and the PostgreSQL images (kept up with
   `sleep infinity`; they hold `mariadb` and `psql`), so it needs no image of its own; when it does not deploy, its
   other steps print `SKIP`. The simulated reboot stops every container of the run, removes the two databases'
   password folders, starts the containers again with `docker start`, then presses **Avvia** and **Riavvia** through
   the adapter. Docker makes the missing mount points again as folders of `root`, which the executor sets aside as
   `.stale-*`: a run without root removes them with one throw-away container of its own (named `<prefix>_cleaner`,
   no network, the Valkey image, only the run's secrets folder mounted), so that image must be local. The `INFO` lines
   of that step say what Docker did with each database (running, restarting, exit code); they are notes, never a
   failure. A real reboot and the firewall step (`HP_ACCEPT_ROOT_CASES=1`) are on the owner's checklist (#101).
4. The last line is `RESULT <n>/<m> passed`, followed by `, <k> skipped (not counted in n/m)` when steps were skipped,
   and the time. The exit code is 0 only when every counted step passed.
5. A `FAIL` of `gate-clean` means the script sent a Docker request the gate refused; that request never reached
   Docker. A `FAIL` of `nothing-left` lists what the run left; find it and remove it by exact name only:
   ```bash
   sudo docker ps -a --filter name=swarmtest_
   sudo docker network ls --filter name=swarmtest_
   sudo docker volume ls --filter name=swarmtest_
   sudo docker ps -a --filter name=hp_bk_op_
   ```
   The last command also lists the job of a backup the panel is running right now (`hp_bk_op_…`): remove a container
   only when its name holds the `<hex>` the script printed.
6. The routing options (`ADR-0037`) have their own check, `infra/linux/accept-app-routing-options.mjs`:
   ```bash
   node infra/linux/accept-app-routing-options.mjs
   ```
   It deploys no stack. It writes a route file with the production writer, starts a throw-away proxy from
   `traefik:v3.7` on `127.0.0.1:16880` and `127.0.0.1:16843` and two small web containers, and asks the proxy what a
   visitor would get (redirect, password, compression, path rules, and the request limit of a protected address, which
   it spends with a few hundred requests to the throw-away proxy): once as a server without Let's Encrypt, once
   with it. Unlike the scripts above it uses the `docker` command line behind a name check, not a gate socket. It
   creates only objects named `hp_swarmtest_rt_<hex>…` or `hp_app_stk_swarmtest_<hex>_…`, puts no label on them (a
   live panel never adopts them) and removes them at the end, also on Ctrl-C. It needs `traefik:v3.7` and the web
   image of the built-in «HTTP + cache» template already on the machine (`SKIP … nothing was created` otherwise) and
   both ports free. In the second pass the certificate authority is a closed local port on purpose, so no
   certificate request leaves the machine: the `INFO` line counts the proxy's error lines about it, and they are
   expected. A `FAIL` of `foreign-containers-untouched` names a container that was on the machine before the run
   and whose networks changed, or that is gone: look at it before anything else.

## 10. Routing options of an address

Each web address of a stack has four options (`ADR-0037`): a redirect to another address of the same stack, password
protection (the browser asks a user name and a password), compression, and up to four path rules that send a
sub-path such as `/api` to another component and port of the same stack. A customer owner or a hosting administrator
of the organisation (`app.update`) changes them on the application page, **Opzioni** next to the address. The server
administrator's console has no such action, and nobody writes proxy configuration.

1. **When a change applies.** Saving stores the options and, when the routes of the stack follow its addresses (first
   case below), queues the route refresh in the same transaction, so no other action can be queued in between; adding
   or removing an address does the same. The panel's periodic check of the applications (every minute by default)
   queues it again when that refresh failed and the addresses changed since it was queued.
   The refresh is a short action on the stack that rewrites `app_<stackId>.yml` for the revision that runs, also
   when a newer version was asked for and not installed (an upgrade that failed before it changed anything): the
   proxy reads the file again by itself and no container is restarted. An option change waits neither the five
   minutes of a health-only change nor the ten minutes after a failed action; after a failed refresh the periodic
   check waits those ten minutes only for the addresses that refresh was queued with (after a restart of the API, which
   remembers no queued refresh, only when the saved addresses are those the last successful publication was made from). A change either reaches every route
   file of the stack that may be in place or is refused, so the panel never shows an option the live file lacks:
   - running or partly running, with no action in progress and the last action not a stop, or with only the panel's
     own route refresh queued or running (it reads the addresses when it runs; the check after it catches a change it
     missed): saved, and the page says «Opzioni salvate: valgono tra qualche istante» (the API answers `applies: shortly`);
   - not installed yet, or stopped (a stop withdraws the routes): saved, and the page says the options apply when the
     application is started (`applies: at_start`); the next start publishes them;
   - any other state (an action the customer asked for in progress, failed, outcome to be verified, or a stop the
     customer asked for that did not finish): refused with `409 RESOURCE_LOCKED` and nothing is saved, because a route file may be in place that
     nothing would rewrite. Let the action finish, or start or restart the application, then save again. After a stop
     that did not finish the application reads running or degraded, so the reason is `stop_unfinished` and the page
     says to press Stop again or Restart.

   Removing an address frees the name for anyone, another customer included, while a live file could still serve
   it, so it is stricter: it is accepted only when the refresh it queues withdraws the name now (first case above), or
   when nothing is published and no action is open (never installed, or stopped). While the panel's own refresh is
   queued or running (it may have read the address already) or a first install runs, it is refused with the same
   `409 RESOURCE_LOCKED`; remove it once that action is over. Adding an address is always possible: it
   reads «In attesa» until a published file holds it.

   An accepted removal of an address whose stack has a route file published does not free the name at once (issue
   #112): the row stays, marked with `removal_requested_at`, and keeps the hostname until a route file without it is
   published (the refresh queued with the removal, a later one, a stop, or the deletion of the stack). The customer
   sees it in the list as «In rimozione», with no button; it is not published, takes no change, is no redirect
   destination and counts in no limit, and the same name added again, by any customer, is refused with
   `DOMAIN_CONFLICT`. With nothing published it goes at once. When the refresh fails (the executor does not answer)
   the address stays marked and the name stays held; the periodic check queues the refresh again after the ten
   minutes of a failed action, as long as the application is `running` or `degraded` and its last action was not a
   stop. While the application is `failed` (a start, a restart or a change of version that did not pass leaves the
   route file as it was), or after a stop that failed before it withdrew the routes, no refresh is queued: the address
   stays marked until a start, a restart, a stop or the deletion of the application succeeds, and until then an
   upgrade or a rollback that drops what it points at is refused with `address_removing`. A removal that stays pending
   for long means the refresh keeps failing or is not queued: look at the stack's status, at its last `stack.deploy`
   operations with an `sys_routes_` idempotency key and at the executor, then let the next refresh run or restart the
   application; nobody deletes the row by hand. To list the
   addresses being removed (read-only):
   ```bash
   cd / && sudo -u postgres psql -X -d hosting_panel -c "select stack_id, hostname, removal_requested_at from app_stack_domains where removal_requested_at is not null order by removal_requested_at"
   ```

   While a run of a task executes (§4a, at most its time limit) it holds the application's lock, so no refresh can
   be queued: a new address is saved, nothing is queued, `routesPending` is true, and the observer's first pass after
   the run publishes it. A change of the options or a removal that has to reach the live file is refused with
   `409 RESOURCE_LOCKED`, retryable, reason `task_running` (the page says to try again in a few minutes), and nothing
   is saved. The panel tells this case from the others by the kind (`stack.task`) of the operation that holds
   `stack:<id>`.

   When the refresh itself fails (the executor does not answer) and an action fails after it, the live file keeps
   what it had: the application's detail then has `routesPending: true` and the page shows «Opzioni non ancora attive»
   next to every address that shows an option, never the option as active. The next successful start, restart or
   refresh publishes what is saved.
   `routesPending` is exact: every successful publication stores, with the routes hash, a fingerprint of the addresses
   and options it was made from (`app_stacks.applied_addresses_hash`), whatever the health of the targets, and the
   field is true exactly while the saved ones differ from it. The same comparison decides whether a change queues the
   refresh in its own request, so a path to a part that has no address of its own, a new address, or the first
   address of an application queues it like any other change. A stop, a recovery or an older release that writes the
   routes hash alone leaves the fingerprint unknown, which reads as pending while routes are published; with nothing
   published (stopped, never installed) nothing is pending. On a running or degraded application the observer ends the
   unknown fingerprint with one routes-only refresh, which stores the fingerprint of the addresses it read. For routes
   an older release published, the file already holds them, so the refresh writes no file; after a recovery it writes
   them again. The observer also counts addresses with neither a
   routes hash nor a fingerprint recorded (not pending) as a change: the request that adds the first address queues
   the refresh, and the first pass after the API starts does not wait out the pause after a failed action. A refresh
   that fails is tried again after that ten-minute pause, like any other (issue #113). After an update from a release
   that did not store the fingerprint, the first pass queues one such refresh for every application it published.
   They run one at a time, on the queue the deploys share. Each holds its application `updating` until it settles,
   and meanwhile a customer's action on that application is refused as busy. It happens once: the stored fingerprint
   ends it.
2. **See the options of a stack** (read-only; the query leaves the verifier column out on purpose):
   ```bash
   cd / && sudo -u postgres psql -X -d hosting_panel -c "select id, hostname, redirect_to_domain_id, compression, access_username, path_routes from app_stack_domains where stack_id = '<stackId>' order by hostname"
   ```
3. **The password.** The panel keeps only a verifier of it (it starts with `$apr1$`), in the database row and in the
   route file; nobody can read the password back. A forgotten password is replaced from **Opzioni** with a new one of
   at least 12 characters that is not easy to guess (the form refuses repeated letters, simple sequences, common words
   and the user name, and **Suggest a password** fills in a generated one that is shown only once, so copy it before
   saving; a password set before this rule keeps working until it is changed). Never paste `app_<stackId>.yml` or the column `access_password_hash` into a ticket: a
   verifier can be attacked offline. The application never receives the user name or the password. The protection also
   refuses the application's own calls to its address: a scheduler that calls itself through it, such as WordPress's, may stop.
4. **The password travels in clear over HTTP** until the address has a usable certificate, and always on a server
   without Let's Encrypt; the options dialog says so on such an address. Once the certificate is usable, HTTP only
   sends the visitor to HTTPS and asks nothing.
5. **A redirect** is permanent and keeps path and query. The redirecting address is published only while its
   destination is. Removing the destination clears the redirect, and the address serves the application again, behind
   the password of the destination (open to all only when the destination was). A redirecting address has no password
   and no path rule of its own: set them on the destination.
6. **A path rule whose target is not ready** (its component is not healthy) is not published: requests under that
   path reach the address's main component until the target reads healthy again. A path must point at an entry
   point of both the version that runs and the one asked for, and an upgrade or a rollback to a version without that
   entry point is refused (`path_target_removed`): remove the path first. The dialog offers only those entry points
   (`pathTargets` of the application's detail) and marks a target the application no longer offers as «Non più
   disponibile».
7. **Downgrade:** procedure 4, step 7. **The real-Docker check:** procedure 9, step 6.
8. **Guessing a password is slowed (`ADR-0037` R13).** Every request to a protected address counts against a limit
   of 100 a minute for each visitor address, with a burst of 200; past it the visitor gets `429 Too Many Requests`
   until the count falls back. The browser shows its plain error page, not the password
   prompt, and a correct password is refused too while the limit is over. The count includes every request, wrong
   password or right: the proxy cannot count only the wrong ones, and a page with many files stays under the burst.
   The numbers are fixed by the platform; nobody, customer or administrator, sets them, and an address without a
   password has no limit and an unchanged route file. What to tell a customer who reports a `429`:
   - wait a minute and try again; a visitor on a shared network (an office, a mobile network, a CDN in front of the
     address) shares the count with everyone behind the same address;
   - a script that fetches the address with the password should slow down;
   - there is no log line, metric or counter for it: the proxy's access log is off. Reproduce it from outside with
     more than 200 requests in under a minute to the address (any user name and password) and read the status.

   The route files of addresses published before this release get the limit when the executor starts
   (`sudo systemctl restart hp-docker-executor` does it again): it rewrites each `app_<stackId>.yml` whose content
   would change and leaves the others alone, so the proxy reloads once for each protected stack, and no application is
   redeployed. A file is left as it is, never rewritten or deleted, and the line `app_stack_routes_left_as_is` names its
   stack id, in three cases: a route line in it does not parse, its route lines hold no address (only a hand edit does
   either), or the write of the new file is refused or fails. Only a failure of the whole pass is logged as
   `app_routes_rerender_failed`. Neither stops the start, and the file is then rewritten by the next change of the
   stack's addresses. The limits of the check, which are the limits of the
   feature: a proxy reload resets every count; the two entry points of an address (HTTP and HTTPS) count separately;
   someone who tries one password every few seconds, or one from each of many addresses, is slowed but not stopped.
   The strength of the password is a separate matter (issue #347).

## 11. Backup and restore of an application

Design record: `docs/architecture/adr/0038-application-backups.md`. The choices in it (K1 to K14) wait for the owner's
approval.

1. **Who and where.** A customer owner or a hosting administrator of the organisation, on the application page
   (`/apps/<stackId>`), section **Backup**: the list needs `app.read`, **Crea backup** and **Ripristina** need
   `app.control`. The server administrator's console has no command for it, only the download of step 11. Nothing runs on a schedule unless the
   application's nightly switch is on (step 10). A customer starts at most six backups or restores of one application per
   hour (`QUOTA_EXCEEDED`); the requests of a server administrator are not counted, and neither are the nightly
   backups.
2. **When the section offers no command**, it says why:
   - backups cannot run on this server (the executor is not available, or the sites' backups are not available on
     it): the routes answer `NOT_SUPPORTED`;
   - the application keeps no data (its template has no data volume);
   - the server has no usable backup destination: the server administrator sets one for the sites' backups
     (`docs/runbooks/tls-and-backup-targets.md`). Applications use those destinations, at most two, and cannot choose.

   An application that was never deployed (a draft) has nothing to save: `409` with its status.
3. **What a backup does.** Its web addresses are withdrawn, the application is stopped, every data volume is copied to
   each destination (one after the other), and the application is started again by an action of its own, which the
   history shows after the backup. **The application does not answer for the whole copy.** An application that was
   stopped stays stopped. While the backup runs, every other action on that application is refused
   (`409 RESOURCE_LOCKED`, to try again later). The executor keeps the rule by itself: while a copy, restore or
   removal job of the application runs or is being cleaned up, it refuses to start, restart, install, update or remove
   that application or a part of it, also when the panel has already closed its action; stopping it stays possible. The same refusals,
   and the refusal of a new copy or restore, hold while a job container of an earlier one still runs, even after its
   job ended or the executor restarted (the executor could not stop or remove it:
   `sudo docker ps --filter label=io.hostingpanel.app_backup_of=<stackId>`); one that has stopped (created, exited or
   dead) does not count, and the executor removes it at its next start, going on to the next one when a removal fails.
   Actions on other applications are not held up: backups and restores
   run in a worker lane of their own, one at a time (a second one waits for its turn), and the nightly clean-ups in
   another. The copy holds the data volumes only: no image, no settings, no web address and none of the **Valori riservati**.
   The data of a database the application uses (a linked database, ADR-0039) are not in it either: that database is an
   application of its own, saved and restored from its own page, and the **Backup** section of the application says so
   when it has a linked database. The two are backed up separately: to bring such an application back as a whole,
   restore on each page the backups made closest together in time.

   A job container that never exits blocks start, restart, install, update and removal of that application for good,
   and the customer only reads that the action could not finish. The way out (server administrator), either:
   - restart the executor, `sudo systemctl restart hp-docker-executor`: at its start it stops and removes every job
     container (label `io.hostingpanel.role=site_job`), running ones included. That also ends every other backup job
     running at that moment (of a site, of the panel, of another application), which then closes as interrupted: first
     check with `sudo docker ps --filter label=io.hostingpanel.role=site_job` that the leftover is the only one listed;
   - or remove that one container by the name the `app_backup_of` filter prints (the one `docker rm` this procedure
     allows): `sudo docker rm -f <name>`.

   Afterwards `sudo docker ps -a --filter label=io.hostingpanel.app_backup_of=<stackId>` lists nothing (if it still
   lists the container, Docker itself cannot remove it: `sudo systemctl status docker`), and only then the customer
   presses **Avvia**. A name with `_rs_` was a restore writing a volume back: its data may be half written, so read
   step 6 first (the **Backup** section names the backup to restore).
4. **Read the result.** «Completato»: every destination has the copy. «Parziale»: one destination has it and the other
   failed; the backup can be restored. «Non riuscito»: no destination has it; the application runs again and its data
   did not change. The list gives a reason in words; the stable code is the `problem` of the row:
   ```bash
   cd / && sudo -u postgres psql -X -d hosting_panel -c "select b.id, b.kind, b.status, b.problem, b.started_at, b.finished_at, b.restore_status, b.restore_problem, c.priority, c.status as copy, c.problem as copy_problem from app_stack_backups b left join app_stack_backup_copies c on c.backup_id = b.id where b.stack_id = '<stackId>' order by b.started_at desc, c.priority"
   ```
5. **Restore.** **Ripristina** on a backup, then the application's name typed again. The panel stops the application,
   saves the data as they are in a backup of kind «Prima di un ripristino», writes the chosen backup back volume by
   volume (what the backup does not hold is deleted from the volume), and starts the application again. The version
   and the settings of the application do not change. If the safety backup reaches no destination, nothing is written
   and the application starts again untouched. The executor checks this by itself: it writes a backup back only after
   it took, in the same run of the executor, a good safety copy of the same restore holding every volume it writes
   (one destination is enough); after
   an executor restart in between, the restore fails with nothing written. Only a volume that is both in the backup and in the application today
   is written; a backup none of whose volumes exist any more cannot be restored. A volume the application has today and the
   backup lacks (added after it) is left as it is: the list flags such a backup (`lacksCurrentData`, never a volume name)
   and the restore dialog says that this data is not in the backup and stays as it is now. When the backup has a good copy on two
   destinations, the same restore job carries the second one too and reads it only if the first could not be opened (its
   destination did not answer the executor's own check, or restic refused its key or found no repository on the first
   volume, before anything was written); a failure after that, or a destination that stops answering in the middle of
   the restore, is not retried from the other copy. A destination the panel can still resolve is tried even when it is
   disabled or archived, so what lets the other copy be used is that the first one fails to open. When the first
   destination is down and the other copy is not enough, restore again once the first destination answers again: a new
   restore reads the first copy again, since a failed restore does not change the status of a copy. For an application that opens its
   first-time setup in the browser (the built-in WordPress), a backup made before that setup, or by a release before this check, is not restored
   while a web address of the application is open to everyone (`409`, reason `protection_required`, nothing written): put a password on every
   address (procedure 10), then restore (issue #374; the rule and its limits are in `ADR-0036` §8.11).
6. **A restore that failed.** When it failed before anything was written, the application starts again by itself.
   When it failed **while writing**, or the panel cannot tell, the application **stays stopped**: its data may be
   incomplete. The **Backup** section then names, by its date and time, the backup to restore: the newest
   «Prima di un ripristino» backup taken from whole data. It is not always the newest of its kind: a backup or a
   restore asked while the data were still half written saves a copy of those half written data, and the list marks it
   («Questa copia è stata fatta dopo un ripristino non finito»), a backup made by hand as well as a safety backup.
   Restoring such a marked copy succeeds but brings the
   half written data back: the section goes on naming the backup of whole data. Do not press **Avvia** first unless losing the state
   before the restore is acceptable: a start, or any other action asked of the application except a backup, takes the
   data as they are once it succeeds, and from then on the section names no backup to go back to. An action that
   fails takes nothing (a start the executor refuses because a backup job of the application still runs, for example:
   step 3), and while one is under way the section still names the backup. The data are half written **now** only
   while the newest operation of the application that decides is a restore whose safety backup (the row with the same
   `operation_id`) has `left_incomplete`: a restore decides unless it was cancelled, failed or not; any other action
   decides only once it succeeded; a backup, a clean-up or the run of a task (§4a) never. `incomplete_data` marks a
   copy of half written data, of either kind. To see both:
   ```bash
   cd / && sudo -u postgres psql -X -d hosting_panel -c "select id, kind, status, submitted_at from operations where lock_key = 'stack:<stackId>' and kind not in ('stack.backup', 'stack.prune', 'stack.task') and ((kind = 'stack.restore' and status <> 'cancelled') or status = 'succeeded') order by submitted_at desc, id desc limit 1"
   cd / && sudo -u postgres psql -X -d hosting_panel -c "select id, kind, operation_id, status, started_at, incomplete_data, left_incomplete from app_stack_backups where stack_id = '<stackId>' order by started_at desc"
   ```
7. **What is kept.** For each application the three newest good backups made by hand and the three newest good safety
   backups, whatever their age; a failed backup, and every nightly backup (step 10), until the retention period of the
   sites' backup policy is over (14 days unless changed). A nightly backup takes no place of the three made by hand. While the data are half written now (step 6), the safety backup the section names to go back to
   is kept too, whatever the count of newer ones; once an action takes the data as they are, it is kept like any other. The backups of a **deleted**
   application stay for that period, then every copy and row goes. The
   clean-up runs with the nightly backup run (`stack.prune`, «Pulizia dei backup»), so the list can show more than
   three for some hours. It is an operation of the platform, not of the customer: the customer cannot open it, and
   while it runs the application page says that the panel is working on its backups and every action on it answers
   `409 RESOURCE_LOCKED`. A destination that fails keeps the rows, and the next night finishes the work.
   On a server with no usable destination the sites' nightly run does nothing, but the applications' clean-up still runs
   once a night, from the schedule hour: it closes the rows an interrupted action left open, and it still tries the
   removal on a destination that is disabled or archived. At most one clean-up is queued for an application each UTC day.
   The executor runs two backup jobs at a time: the sites' nightly backups and the panel's own nightly copy, queued in
   the same run, may find both taken by a clean-up, an application's backup or restore, or another job (the copy
   before a WordPress update). A refused one is asked again every minute under its own operation, but the night has
   one wait, shared by the sites and the panel copy with all its destinations: **15 minutes** in all from its first
   refusal. After it, each one still refused fails at once as before (a site as `site_busy`) and gets its next backup
   the next night; each night has at most one panel copy. It is reported like any failed nightly backup: the site's
   backup list shows it failed, and the server administrator's **Stato** page shows the alert of the site's failed
   backup or of the panel's. While the night waits, the worker lane of the sites' and the panel's backups is held: a
   backup, a restore or a download a person asks for then starts when the wait ends, at most 15 minutes later. A site
   that waits is locked as during its backup (its actions answer `409 RESOURCE_LOCKED`). The wait is kept in memory:
   restarting `hp-api` during the run starts another one. A backup a person asks for, and the one before a WordPress
   update, never wait for a job: with both taken they are refused at once.
8. **Where the copies are** (server administrator). One encrypted repository per application per destination, next to
   the sites' ones and with their key: on a local destination the folder `stacks/<stackId>` under that destination's
   folder (`/var/lib/hosting-panel/local-repos/<targetId>` unless `HP_BACKUP_LOCAL_ROOT` says otherwise), on S3 the
   same path under the destination's location. Never write, move or delete there by hand. The page
   **Amministrazione › Backup** counts these copies with the others of a destination, except the failed ones without a
   snapshot; a destination that holds any other copy cannot be deleted. Deleting a destination drops the failed copies
   that never had a snapshot (an unreachable destination could never clear them); what such a job may have written stays
   on the destination, outside the panel.
9. **The backup or the restore reads «Da verificare».** Procedure 2 applies: the panel reads the state of the
   application and of the job from the executor and settles the action; it never sends a copy or a restore twice. A
   job the executor no longer knows (it restarted) is closed as interrupted. While the executor reports that it is
   still changing the application (withdrawing its addresses or stopping its components), what it lists may be half
   done: the panel decides nothing, leaves the action «Da verificare» with its lock and reads again at the next pass,
   and that wait does not count towards the 30 minutes of procedure 2. The action also reads so when the panel
   lost track of a job the executor had accepted (no answer, an answer the panel could not read, or the database
   failed while the job ran): until the job's end is read, the application keeps its lock and nothing can start it,
   because the job may still be reading or writing its data.
10. **The nightly backup** (`ADR-0038` K12).
    - **The switch.** In the **Backup** section, **Salva questa applicazione ogni notte**. It is off for every
      application, those that exist and the new ones. Anyone who may control the application (`app.control`) changes it
      (`PUT /v1/organizations/<orgId>/app-stacks/<stackId>/backup-schedule`); a change writes the audit row
      `app.stack.backup.schedule`, a repeat of what is set writes none. While it is off the application is saved only by
      hand: a switch turned off while the night is already checking that application takes effect, because the night reads
      the switch again at the moment it queues the backup, and an application switched off by then is neither queued nor
      stopped (a backup already queued stays as it is). **While it is on, the application is stopped for the length of its backup** and starts again by itself (an
      application that was stopped stays stopped), until a backup without stopping exists (issue #58); the section says so.
    - **When.** After the sites' nightly run is over (the row of the sites' run in the audit log is written), for that
      run's day, and only when a usable destination exists. One application at a time: the next is queued only when no
      backup or restore of an application is waiting or running on the server. The backup is of kind «Notturno»
      (`scheduled`), has no user, so the customer's hourly limit does not count it, and its key is
      `app-backup:<stackId>:<day>`, so a day never queues one application twice. No request of a user can take a key that
      starts with one of the reserved prefixes the server builds its own keys from (`app-backup:`, `app-prune:`,
      `panel-backup:`, `resume:`: 400 `VALIDATION_ERROR` on `Idempotency-Key`, reason `INVALID_IDEMPOTENCY_KEY`), so a
      customer cannot use up a night's key in advance. If one of those keys was nevertheless taken before the rule
      existed, only that piece of work is skipped (the panel copy or an application's clean-up of that night, with one
      warn line `panel_backup_not_queued` or `app_stack_prune_not_queued`; the start after a backup or a restore,
      `app_stack_resume_not_queued`: the backup or restore still ends, the application stays stopped and its owner
      starts it). An application whose switch was turned on today is first saved the next night.
    - **What is skipped.** The application is not stopped, and the section says the night and the reason of the last
      skip: a customer operation in progress; a status other than running or stopped (degraded, failed, unknown, or
      still being created or deleted); no data volume; or no room: before it queues an application the panel asks each
      destination the check the backup itself would run first, and a destination that would refuse the copy for lack of
      space skips the night (`no_space`) instead of stopping the application for nothing. An application held for a
      moment by the nightly clean-up (`stack.prune`) is asked again on a later pass of the same day, and the check of the
      destinations is not run for it. An error while queuing one application that none of these names never stops the
      night: the application is closed for the day with the skip `queue_failed`, the log of `hp-api` gets one line
      `app_nightly_backup_queue_failed` with the application and the code of the error, and the next application is
      asked (a log line and the count of the record, no alert). One record,
      `backups.app_nightly_run`, says per day how many were queued and how many skipped and why, and is written once even
      when two API processes finish the night together; the sites' record `backups.nightly_run` is not changed.
    - **The alert.** `app_backup_failed` («Stato» of the server administrator, warning, in English and Italian, with a
      link to the page of the application): the newest nightly backup of an application whose switch is on failed, or
      reached only some of its destinations (`partial`: it was saved on one and failed on the other, so the application
      has a copy in one place only), or the night was skipped for lack of space. **A failed or partial backup clears only
      when a later backup of the application succeeds**: a night that queues the application does not clear it, and a
      partial night after a failed one keeps it. A skipped night (`no_space`) clears when a later
      night queues the application or skips it for another reason. Both clear when the switch is turned off, and a failed
      or partial backup from before the switch was last turned on does not count (the schedule keeps `enabled_at`). A nightly
      backup left as «Da verificare» keeps the alert of an action whose outcome is unknown (procedure 2) and not this one.
      Open the application, check the destinations in **Backup** with **Prova la connessione** and free space. See the
      nights and the last skip, and the nights that could not be queued:
      ```bash
      cd / && sudo journalctl -u hp-api --since "2 days ago" | grep app_nightly_backup_queue_failed
      cd / && sudo -u postgres psql -X -d hosting_panel -c "select s.stack_id, s.enabled, s.enabled_at, s.last_run_on, s.last_skip, s.updated_at from app_stack_backup_schedules s order by s.updated_at desc"
      cd / && sudo -u postgres psql -X -d hosting_panel -c "select timestamp, details from audit_events where action = 'backups.app_nightly_run' order by timestamp desc limit 10"
      ```
    - **Downgrade.** `hp-update --allow-downgrade` exits with **code 8** when the target release does not list the feature
      `app-backup-schedule` and a switch is on for an application that is not deleted, or a backup of the nightly kind
      exists: an older release never saves an application at night and counts that kind as a backup before an update.
      Turning the switches off is not enough: the nightly backups already made keep the gate shut, switch on or off, and
      go only with the clean-up (as for any backup of an application, step 7). Those of a live application never age
      out: it keeps its newest good backups, and the manual and safety ones take at most 6 of those places. So the ways
      out are to delete the application (its nightly backups age out once the retention period is over) or to force it
      with `--allow-feature-loss`. The migration
      `0037` is additive, so the automatic rollback of a failed update stays ungated.
    - **Limits.** There is no quota for the nightly backups: an application with the switch on is saved every night, and
      the copies of every application count on the destination. The estimate of the space in the administrator's backup
      page leaves the applications out. The list of backups shows the newest 100 of an application, so after about three
      months of nightly copies the oldest are not listed (they are still kept until their retention period is over).
11. **Download one backup as a tar archive** (server administrator only, `ADR-0038` K13). A customer has no route and no
    button for it: an application may have written a copy of a generated secret into its own files, and the panel
    cannot tell which.
    - **How.** Open `/admin/apps/<stackId>`, section **Backup**. It lists the application's good backups (when, kind and
      the names of the destinations that hold a copy), newest first, and never starts a backup or a restore. **Scarica**
      asks the panel to prepare the archive (the page follows it; a large application can take several minutes); when
      it is ready **Salva l'archivio** downloads `<application>-backup-YYYY-MM-DD-HHmm.tar`. The archive stays ready
      for **60 minutes** («Conservato fino al …»), then the executor removes it; ask again after that. There is one
      archive per application: preparing the archive of another backup of the same application drops the previous
      one.
    - **What is in the file.** The **raw files of each data folder** of the application, one top-level folder per data
      volume, named by the template's volume key, with owners, modes and symbolic links as saved: for a database application the database's own data files, usable with
      the same image, **not an SQL dump**. It may hold passwords the application wrote into its own files: keep it as
      safely as the server itself. The page says the same, in English and Italian. It is not encrypted.
    - **What it does to the application.** Nothing: the job reads the copy in the repository, never the application's
      volumes, so the application is not stopped and keeps its status. While the archive is prepared the application's
      lock is held (operation `stack.download`): another action asked in that
      moment answers `409 RESOURCE_LOCKED`, and the nightly backup of the application waits and is asked again on a
      later pass of the day. It is queued in the customer's organization but is not the customer's operation: their
      application page shows no operation to follow and no progress, only the line that the panel is working on the
      application's backups (as during the clean-up of step 7); their list of operations does not hold it, and its read
      by id answers `404`, so the administrator's name never reaches them. A backup removed by the clean-up, a deleted application, and a backup that keeps a copy on another destination after the clean-up forgot the copy its archive was made from, release their archive. A delete that the recovery or an administrator's unlock closed releases nothing then: the first observer pass after the next API start asks the executor to discard it (ADR-0038 K13), and otherwise the archive expires 60 minutes after it was ready.
    - **Why it can fail.** The page says «Il server non ha abbastanza spazio libero per questo archivio»: the executor's
      folder for archives (`/var/lib/hosting-panel/backups/archives` unless the executor is set otherwise) needs the size of
      a restore plus 1 GiB free; free space there and ask again. A refusal as busy: another action holds the
      application, or the executor already runs two backup jobs (`BACKUP_MAX_RUNNING_JOBS`); try again in a moment.
      «Quell'archivio non è più disponibile»: the archive is gone; prepare it again. There is no hourly limit for the administrator: the
      one archive per application, the lock and the two running jobs bound it.
    - **See it.**
      ```bash
      cd / && sudo -u postgres psql -X -d hosting_panel -c "select id, kind, status, archive_status, archive_problem, archive_ready_until from app_stack_backups where stack_id = '<stackId>' order by started_at desc"
      cd / && sudo -u postgres psql -X -d hosting_panel -c "select timestamp, action, details from audit_events where action like 'admin.app_stack.backup.download%' order by timestamp desc limit 10"
      ```
      The audit rows `admin.app_stack.backup.download` (the request) and `admin.app_stack.backup.download.fetched` (the
      first range read) hold ids only. An archive in the executor's folder is
      `/var/lib/hosting-panel/backups/archives/<operationId>.tar`; never copy or delete it by hand (the executor removes it when it
      expires), and the job container of the preparation is `hp_bk_<operationId>_tar` (procedure 9 lists leftovers).
    - **Downgrade.** The migration `0039` adds five empty columns to `app_stack_backups`; an older release ignores
      them and no gate is added: an archive is transient.
12. **The destinations of one application** (server administrator, `ADR-0038` K14).
    - **Choose.** **Amministrazione › Applicazioni**, **Apri**, then the section **Destinazioni dei backup** (between the
      components and the logs). **Usa le destinazioni predefinite** is what every application does until someone chooses:
      the usable destinations of the default policy of the sites. **Scegli le destinazioni per questa applicazione**
      takes one or two of the server's destinations, the first has priority 1; the same one cannot be picked twice. The
      choice applies to the next backup, by hand or at night; the copies already made stay where they are, and the
      clean-up and a restore follow the destinations of those copies. The retention days stay those of the default
      policy. Only the server administrator sees and changes it: the customer's page does not show where the copies go.
      Each save writes the audit row `app_stack.backup_targets.update` (the destination ids and nothing else); a save
      that is refused (a destination that does not exist or is archived: 404) writes nothing and keeps the old choice
      (`PUT /v1/admin/app-stacks/<stackId>/backup-targets`, body `{ "targetIds": null }` or
      `{ "targetIds": ["bkt_…", "bkt_…"] }`).
    - **A chosen destination is archived or switched off.** The choice is kept and the page marks that destination
      («archiviata» or «disattivata») with a warning. An archived one stays in its list, greyed out: it cannot be picked
      again, and a save that still names it is refused on the page, with its name, until it is replaced or the default
      destinations are chosen. A switched-off one can be saved as it is. When none of the chosen destinations can be
      used, the application is **not saved anywhere**, and never on the default destinations: a backup by hand is
      refused (the customer reads that backups are not active yet and to contact the hosting provider), and the nightly
      run (switch on) does not stop the application, closes the night with the skip `no_destination` and raises the
      alert `app_backup_failed` with the reason `no_destination` (step 10, **The alert**). It clears when a later night
      queues the application or skips it for another reason, or when the switch is turned off. The way out is to open
      the application and choose other destinations, or to switch the chosen ones on again (**Amministrazione ›
      Backup**). A destination an application chooses cannot be deleted (`in_use`); archiving it is allowed and keeps
      the choice. An application with no choice, while the default policy has no usable destination, waits for one and
      records nothing; the other applications are saved.
    - **Read it.**
      ```bash
      cd / && sudo -u postgres psql -X -d hosting_panel -c "select stack_id, target_id, priority from app_stack_backup_targets order by stack_id, priority"
      cd / && sudo -u postgres psql -X -d hosting_panel -c "select timestamp, details from audit_events where action = 'app_stack.backup_targets.update' order by timestamp desc limit 10"
      ```
    - **Downgrade.** `hp-update --allow-downgrade` exits with **code 8** when the target release does not list the feature
      `app-backup-targets` and an application that is not deleted has a destination chosen: an older release does not
      read the choice and would save that application to the default destinations, the ones the administrator left out,
      without saying so. The choice counts whatever the destinations are, archived ones included (the application keeps
      its choice, and an older release would ignore it all the same); the choice left in a deleted application does
      not count, because nothing reads it. A last night skipped for `no_destination` blocks too, even after the choice
      is dropped: an older release does not know the reason and shows its text as `undefined`. See what blocks, and the
      nights skipped for `no_destination`:
      ```bash
      cd / && sudo -u postgres psql -X -d hosting_panel -c "select s.id, s.name, t.target_id, t.priority from app_stack_backup_targets t join app_stacks s on s.id = t.stack_id where s.deleted_at is null order by s.id, t.priority"
      ```
      To go back without forcing, open each application in **Amministrazione › Applicazioni** and press **Usa le
      destinazioni predefinite**, then wait for a night that saves each application whose last night is
      `no_destination` (its switch on), or turn that application's nightly backup off (the skip is cleared at once), and run
      the downgrade again. The other way out is `--allow-feature-loss`, which
      leaves those applications saved to the default destinations and the skipped night named `undefined` until a later
      night; an older release also cannot delete a destination an application chose (the foreign key refuses
      it). The migration `0040` is additive, so the automatic rollback of a failed update stays ungated.
    - **The real-Docker check** (procedure 9) has, after the steps that remove a snapshot, a destination of an
      application's choice under the same root (the steps `second-destination-init`,
      `chosen-second-destination-takes-the-backup` and `cleared-choice-lands-in-the-default-destination`): a backup told
      to use it writes only in its own `stacks/<stackId>` folder, and the next one, with no choice, only in the default
      destination's. Those steps passed on real Docker on 2026-12-04 (procedure 9). Which destination the panel names
      (the choice itself) is the API's decision and is covered by its tests; an S3 destination cannot run there.
13. **Limits.** No restore into another application, no download of a backup by the customer, no backup without stopping,
    and a destination per application only for the server administrator (step 12, `ADR-0038` K14). A restore does not bring back a
    device file or a file capability (the `security.capability` attribute): the restore job holds the four capabilities of
    `ADR-0038` K4 and no `MKNOD` or `SETFCAP`, and it is never widened for them. A volume that holds either may not come back
    identical. The script of procedure 9 checks that hard links, user extended attributes and fifos do come back. The steps for
    this, two local destinations (one not mounted, then the restore from the other) and an S3 destination on a RustFS
    stand-in, are in `infra/linux/accept-app-stack-backups.mjs`; the S3 steps are skipped with their reason when the RustFS
    image is not on the machine, and a real bucket is for the owner to try (checklist #101). Those steps ran on real Docker
    on 2026-12-04, on a test machine, together with the panel restore after `hp-restore-panel` with an application, its
    backups and its links in the data (`infra/linux/accept-m3-panel.mjs`) and the databases script (a client application
    that logs in, and the simulated reboot): they passed. Run again on 2026-12-04 on the code of the batch,
    before #75 was added: the backups script passed 50 steps and skipped 2 (the device file and the file capability),
    the choice steps of step 12 among them; the panel restore passed 13 (with the batch's `hp-restore-panel.sql`); the databases
    script passed 32 and skipped 1 (the firewall step). The device file and the file capability are the limit above: the
    script prints what it observed for each and counts neither. The firewall step of the databases script needs root and
    stays on the owner's checklist (#101). Not tried on real Docker: the nightly phase. The download of step 11 ran on
    2026-12-03 (`ADR-0038` §5). A copy is taken with the application stopped, so a database inside it is saved as its
    files on disk.

## 12. Databases and private links

1. A database is an application like the others, installed from a template of category `database`. Three come with
   the panel, disabled until the server administrator publishes them: «Database MariaDB» (`atpl_mariadb`), «Database
   PostgreSQL» (`atpl_postgresql`) and «Archivio Valkey» (`atpl_valkey`). A database has one component, one port and no
   web address: nothing outside the server reaches it, and no other application does until it is linked to it.
   «Database MariaDB» has a second version (`atv_mariadb_2`) that keeps the database's temporary files on its data volume
   instead of the 64 MB `/tmp`: a database installed before it stays on version 1 until its customer accepts the
   upgrade (a short stop, the data stays), and the real-Docker check of procedure 9 proves the move.
   «Archivio Valkey» has a second version (`atv_valkey_2`): the same 256 MB ceiling under a 512 MB limit instead of
   384 MB, and a description that says a full store refuses new writes; its upgrade asks the customer 128 MiB more of
   the memory maximum and is refused, the store untouched, when the customer is already at it.
   «Database PostgreSQL» has a second version (`atv_postgresql_2`) that names the data directory (`PGDATA`,
   `/var/lib/postgresql/18/docker`, the one version 1 already used), so an image of another major version would find the
   data instead of starting an empty database beside them: PostgreSQL is then expected to refuse to start (not tested,
   no image of another major version is allowed today); its upgrade keeps the data.
   A change of major version of a database is not a template upgrade: it is a dump of the old database and a restore
   into a new database application of the new version, made with the database's own tools; the panel has no step for
   it and never converts the data. Whoever writes a template with a database image keeps the same major version in
   every version of that template, publishes another major version as a template of its own and, where the image
   chooses its data folder by version (PostgreSQL does), names that folder in the template.
   The review of an upgrade and the one of a rollback each mark a component that keeps data (it mounts a volume in either
   version) and runs another image (`newImageOnData` of the plan answer, issue #214) with a line asking for a backup
   first: it is a warning and the customer's confirmation is asked as before, never a refusal, so an ordinary minor
   update of a database still goes through.
2. **Linking.** On the page of an application, section «Database», the customer picks one of their own databases and
   presses **Collega**; the page of either side has **Scollega**. Both need `app.update` on the two applications of
   the link, and the list offers only the databases the person may read and update (the ones they may read, for a
   person who cannot update the application itself, such as any user of a suspended customer; **Collega** is then
   refused with its reason), at most 50, by name. The search reads the customer's databases 500 at a time, up to 5,000
   in all, and checks at most 500 of them for an address. A database the person may not use counts toward the 5,000
   but takes no check and no place in the list; one that cannot take a link takes a check. A database with 5,000
   others sorting before it, or with 500 sorting before it that the person may use, is not listed, and the list can
   be short or empty. A link joins two
   applications of the same customer; an application has at most 4 databases and a database at most 8 applications.
   The page of the database (section «Collegamento») shows what to type into the application: the address, the port,
   the database name and the user name, the last two each with a «Copia» button (the page of an application shows the
   same values under each database it uses). The password is not on the page: it is the one the customer set when
   installing the database, and the panel cannot show it again. The two names come from the plain environment of the
   installed plan (`MARIADB_DATABASE` and `MARIADB_USER`, or `POSTGRES_DB` and `POSTGRES_USER`); «Archivio Valkey» has
   neither, so its page shows the address and the port only, and Valkey has no password (ADR-0039 D4). The panel
   copies no address, name or password from one application to the other: the customer does. The `connection` of the
   links answer has exactly `host`, `port`, `database` and `user` (`docs/api/openapi.yaml`), and the two names are
   text, never a secret. A customer who lost the password of a database
   cannot read it back: it is replaced only by installing a new database (a value replaced on an installed database
   changes nothing, ADR-0039 D4), and the panel offers a suggested password, shown once beside the field of the install
   form and of a database not installed yet.
3. **What a link is on the server.** The executor attaches the database's container to the private network of the
   application, under the name `stk-<…>` (the database's id with `-` in place of `_`). Nothing else changes: no
   container is restarted or recreated, no port is published, the proxy is not involved. What Docker has (read-only):
   ```bash
   sudo docker inspect hp_app_<databaseStackId>_<componentKey> --format '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}{{println}}{{end}}'
   ```
   It lists the database's own network (`hp_appnet_<databaseStackId>`) and one `hp_appnet_<stackId>` for each
   application the database is attached to.
4. **The state of a link.** What the panel recorded:
   ```bash
   cd / && sudo -u postgres psql -X -d hosting_panel -c "select id, consumer_stack_id, provider_stack_id, state, updated_at from app_stack_links order by provider_stack_id, created_at"
   ```
   `consumer_stack_id` is the application, `provider_stack_id` the database. `active` («Attivo»): the server
   confirmed the attachment. `pending` («In attesa»): recorded, not confirmed. `removing` («Scollegamento in corso»):
   the row goes away once the server has confirmed the detach. The panel brings the server to the rows by itself:
   when a link is created or removed, at every installation, start or restart of the database or of an application
   linked to it, and about once a minute for whatever still waits (at most 20 databases per pass, and no new database
   after 45 seconds of the pass: the next pass begins with the databases it did not reach). There is no button to
   retry, and none is needed. A backup of a database (procedure 11) stops it for the copy: the applications linked to
   it cannot reach it until it runs again. Its links stay as they are (an attachment outlives a stop, and a link
   call never starts a container), and the start that follows the backup applies them before the database runs.
5. **A link that stays `pending`** is waiting for one of these: the database or the application has never been
   installed (the database has no container, or the application has no private network yet); one of the two is in the
   middle of an operation; the executor did not answer; the installed version of the database has more than one
   component. A waiting link never fails or delays a start: the application starts without it and cannot reach the
   database until the link is `active`. Check both applications (procedure 1) and the executor
   (`sudo journalctl -u hp-docker-executor`).
6. **Deleting.** A database that an application still uses cannot be deleted, and cannot move to a template version
   that is not linkable (more than one component, or no single port): the panel answers `database_in_use`. Disconnect
   it from every application first. Deleting an application marks its links `removing`: the rows stay, and still
   count towards the database's limit, until the next pass confirms the detach (about a minute; a delete that failed
   before the detach leaves them for that pass). A `removing` link of an application being deleted does not hold its
   database back from a delete, but it does from a move to a version that is not linkable (every row counts there, even
   that of an application already deleted): try again after the pass. The executor also detaches the databases from the
   private network before it removes that network, and the databases keep running.
7. **Never run `docker network connect` or `docker network disconnect` on a stack's container by hand.** The panel
   does not notice: its state stays as it was until the next pass for that database (a link created or removed, a
   start of the database or of one of its applications), which puts the server back to what the rows say.
8. **Replacing the password of a database that exists does not change it.** The images read their `*_PASSWORD_FILE`
   files only when they initialise an empty data directory (the images' own documentation; not proven on real Docker
   in this repository), and a reinstall keeps the data volume. So a new value in **Valori riservati** of a database
   changes nothing in the database that is installed: it keeps the password it was created with, and the page says so
   (message after a replacement and a note under the field). The new value is used only by a database created again
   from empty. Changing the password of an existing database is not a feature of the panel, and the page does not
   promise it.

## 13. Administrator: the page and the logs of a customer's application

Only a server administrator, and only where `applicationStacksAvailable` is `true` (`ADR-0041`). No support visit is
needed, and a support visit gives none of this.

1. **Amministrazione › Applicazioni**, then **Apri** on the application's row. The page (`/admin/apps/<stackId>`)
   shows the customer, the template and its version, the status the customer sees, the web address («Nessun indirizzo
   web» when the application has none) and every component with its last observed health. It shows no parameter, no
   secret and no plan.
2. **Registri** on that page: choose a component and read its last lines, 1 to 500. They are the lines the customer
   sees on their own page, with the application's secret values masked.
3. **Every read is recorded.** The audit action is `admin.app_stack.logs.read`, on the application, with the customer's
   organisation, the component and the number of lines asked; it never holds a line that was read:
   ```bash
   cd / && sudo -u postgres psql -X -d hosting_panel -c "select timestamp, actor_id, organization_id, target_id, details from audit_events where action = 'admin.app_stack.logs.read' order by timestamp desc limit 20"
   ```
4. What the answers mean: `403` the caller is not a server administrator (also recorded); `422` applications are off
   on this server; `404` the application is unknown or deleted, or it has no component of that name; `503` the
   executor is not running, or the lines of that component cannot be masked (step 5).
5. **`503` («not available right now») for one component, while other components read.** The panel refused lines
   it could not mask; the customer sees the same answer on their own page, and the executor writes no line about
   it. The answer does not say which of these it is, so try them in order:
   1. A secret file the component's container was given is missing, or Docker recreated it as a directory: after a
      host reboot (procedure 8), or after an installation or an update that stopped before the component started.
      The customer (or a hosting administrator of the organisation) presses **Riavvia**, which writes the files
      again; for a stopped installation, fix its cause and **Reinstalla**.
   2. Still refused after **Riavvia**: a private value of the component is shorter than 6 characters, not counting the characters a log line
      does not show. It was set
      before this rule (a new one is refused, and a generated one has at least 8); the application still starts with
      it. The customer replaces it in **Valori riservati** with one of at least 6 characters, then presses
      **Reinstalla**. The panel does not say which value is the short one. A short *line* of a multi-line value is
      not a short value: a read masks it where the value puts it, in consecutive lines of one stream whose lines
      together hold at least 6 characters (line breaks counted). It stays visible when it is shown alone, when other
      output comes between the value's lines, when the read starts inside the value, or when the application prints
      only part of it.
   3. Still refused, and the executor's secret folder (`HP_SECRETS_ROOT_DIR`) was changed after the component's
      container was created: that container still has its secret files from the old folder, so its lines cannot be
      masked. **Riavvia** keeps the same container and its binds (it writes the files in the new folder, which that
      container does not see), and so does **Reinstalla** while the component's plan is unchanged, except the first
      **Reinstalla** of an older container (procedure 8a), which replaces it with its files from the current folder
      and so ends the refusal. Either put the earlier folder back in the executor's configuration, or have the
      customer give a new value, in **Valori riservati**, to one of the component's private values that is a secret
      file, then press **Reinstalla**: the changed plan creates the container again, with its files from the current
      folder. When every secret file of the component holds a generated value, the customer has no value to give:
      only an upgrade that changes the component creates the container again; otherwise put the earlier folder back.

## 13a. Administrator: recreate one component of a customer's application

The only change a server administrator makes to a customer's application (`ADR-0041` T13, issue #352): the container of
**one** component is replaced by a new one, made from the same software and the same settings. What the component wrote
outside its volumes, in its writable layer (procedure 19), goes away with the old container. Nothing else of the
application is touched: the other components are not replaced or removed, and the volumes and their data stay.

1. **Where.** The application's page in **Amministrazione › Applicazioni** (procedure 13), button **Ricrea** on the
   component's row. Only a component that can write to its own files (`standard`) has it; a `strict` component has a
   read-only root, so a new container would free nothing, and the page says so (the route answers `422` with the reason
   `component_strict`). A customer never sees the button or the action: it is not in their `allowedActions`.
2. **Before pressing it.** The application must be running (or degraded, failed or unknown). A stopped application is
   refused (`409` `RESOURCE_LOCKED`, `details[0].reason` `stopped`): ask its customer to start it, then try again. While
   another change runs on the application the request is refused too (`409` `RESOURCE_LOCKED`, retryable): wait for it
   to end. The software is not
   downloaded again: a component whose software is no longer on the server is refused (`STACK_IMAGE_MISSING`,
   procedure 2 step 3).
3. **The dialog** says what is lost (the files the component wrote outside its data folders, such as caches, temporary
   files and packages it installed), that the components that depend on it restart and that a web address pointing at it
   is unreachable for a short time, and that the customer sees the application as being updated and is not notified.
   The administrator types the component's key to confirm (a different key is a `400` with the reason
   `confirmation_mismatch`). No second factor is asked, and the request carries an `Idempotency-Key`: repeating it with
   the same key does nothing new.
4. **What happens.** The application's status is `updating` until it ends. The operation's steps are: check the
   request, create, start, wait until ready, publish, finish. It leaves a row in the application's history, with the
   operation id, and the customer sees the same progress card as for any change. The container is replaced and
   started, and its dependants (the components that depend on it, directly or not) are restarted after it. Private
   links to databases are laid out before the start, as for any start.
5. **When it ends.** The measured size of the component's writable layer is cleared in the same step that settles the
   operation, so the alert of procedure 19 ends at once; the observer measures the new layer at its next turn, within
   about a quarter hour. If the operation fails after the old container was removed, the status shows it and the history
   row names the problem and the step: read it as for any failed action (procedure 1) and press **Ricrea** again, which
   is accepted from a failed application too. If it ends `unknown`, the recovery of the panel only reads (procedure 2);
   press **Ricrea** again once the state is known. Nothing recreates a container by itself: the observer, the reconciler
   and the recovery of an operation never do.
6. **Every recreation is recorded.** The audit actions are `admin.app_stack.component.recreate` (the administrator's
   request: the application, the customer's organisation and the component; written once, not again for a repeated
   `Idempotency-Key`) and `app.stack.recreate_component` (the operation, on the application). Neither holds a path,
   a Docker identifier or a secret:
   ```bash
   cd / && sudo -u postgres psql -X -d hosting_panel -c "select timestamp, actor_id, organization_id, target_id, details from audit_events where action in ('admin.app_stack.component.recreate', 'app.stack.recreate_component') order by timestamp desc limit 20"
   ```
7. **Going back to an older release.** Wait until no recreation is open (procedure 4, step 13): `0.19.0` does not
   know the operation and would leave the application `failed`.

## 14. Administrator: a terminal in a component

A text shell (`/bin/sh`) inside the container of one component, for a server administrator (`ADR-0041`). It is the
terminal of the sites (`ADR-0027`) with a different place and a different user.

1. **Open it.** On the application's page (procedure 13), **Terminale** on the component's row. The account needs
   two-step authentication, and every open asks for a **new** six-digit code: a code already used, also for signing
   in, is refused until the next one. Wrong codes count like the ones of a sign-in: the fifth locks the account for 15
   minutes.
2. **What the shell is.** It runs as the user the component runs as, in the component's own container: no capability,
   a read-only base file system, the component's memory and process limits, only the component's volumes and networks.
   The panel never opens a shell on the host and never starts a helper container for this. The tools are the ones in
   the image, often very few; full-screen programs (editors, pagers, `top`) do not work. **Ctrl-C** stops a command,
   **Ctrl-D** ends the shell, **Chiudi** ends the session.
3. **What it can reach.** The secret files of the application in `/run/secrets`, and the secrets a template of the
   extended format gives in the component's environment (the shell inherits it: `env` prints them), are readable from
   the shell and are **not** masked: never paste what a session prints into a ticket. The shell can change the
   application's data in its volumes; the panel records that a session took place, never what it did.
4. **Limits, shared with the sites.** Four sessions on the server, counting sites and applications together; one per
   component (two components of one application may each have one). A session ends by itself 60 seconds after the
   page stops reading (tab closed or asleep) or 30 minutes after it was opened.
5. **When an open is refused**, no code is spent unless the code itself was wrong:

   | The page says | Reason | What to do |
   | :--- | :--- | :--- |
   | the component is not running | `container_down` | The application was never installed or is stopped: its customer starts it (**Avvia**), then try again. |
   | the application is being changed | `site_changing` | An operation holds the application (install, start, stop, upgrade, delete). Wait for it. |
   | a session is already open in this component | `site_busy` | Close that session, or wait 60 seconds after its page was closed. |
   | the server has no free session | `server_full` | Four sessions are open on sites and applications. Close one. |
   | the server cannot run applications now | `503` | The executor is stopped, or older than the API: `systemctl status hp-docker-executor`. |

6. **How a session ends.** `closed` (the administrator), `shell_exited` (Ctrl-D or `exit`; also an image with no
   `/bin/sh`, where the session ends at once), `idle`, `time_limit`, `container_gone` (the application was stopped,
   restarted, upgraded, rolled back or deleted while the session was open: open a new one with a new code),
   `executor_gone` (the executor stopped or was restarted), `not_started` (the executor refused the open). At every
   end where the container is still there, the executor kills what the session started, also what was left in the
   background with `&`, `nohup` or `setsid`; it never touches the component's own processes. In an image with no
   `/bin/sh` the engine refuses that clean-up too (`OCI runtime exec failed`, exit 127 or 126): no shell ever ran
   there, so the executor counts it as done and logs no `terminal_kill_failed`.
7. **What is recorded.** `admin.terminal.open` and one `admin.terminal.close` per session, on the application, with the
   component, the container's name, the duration and the reason; `admin.terminal.denied` for every refused code that
   reaches the API; a code that is not six digits is refused by the web (400) with no row.
   Nothing typed and nothing printed is stored or logged anywhere. An audit row written since this release names its
   session by `sessionRef`, the first 16 hex characters of the SHA-256 of the session's id, never by the id itself
   (rows written before keep `sessionId`); the first query prints that reference beside each session, so that the rows
   of one session can be found. The sessions and their audit rows:
   ```bash
   cd / && sudo -u postgres psql -X -d hosting_panel -c "select id, left(encode(sha256(convert_to(id, 'UTF8')), 'hex'), 16) as session_ref, user_id, stack_id, component_key, opened_at, closed_at, close_reason from admin_terminal_sessions where stack_id is not null order by opened_at desc limit 20"
   cd / && sudo -u postgres psql -X -d hosting_panel -c "select timestamp, action, actor_id, target_id, details from audit_events where target_type = 'app_stack' and action like 'admin.terminal.%' order by timestamp desc limit 20"
   ```
8. **After the executor was restarted.** Nothing to do. The open sessions end as `executor_gone`, and at its start the
   executor kills what a session left in every running component that still has a command open, without restarting
   any component. If that pass fails, the executor logs one line with `"event":"terminal_reap_failed"` and a code
   (`journalctl -u hp-docker-executor`); it tries again at its next start. In a component whose own environment
   spells the session's mark (step 10), that pass kills nothing: the executor logs one line with
   `"event":"terminal_own_mark"` and the number of such components, and what a session left there stays until the
   customer's **Riavvia**.
9. **Known limits.** A process that deliberately leaves the session and removes the session's mark from its own
   environment survives the end of the session; a background program can also survive when the executor dies within
   a few milliseconds after a shell ended by itself (the clean-up starts at once, before the executor decides which end
   it was, and covers a death after that). Either stays inside the component's limits, and nobody is connected to
   it: the customer's **Riavvia** on the application ends it. After a downgrade to the previous release, a shell left
   in a component is not cleaned by the old executor (it cleans sites only): **Riavvia** ends it as well.
10. **A value that holds a platform mark.** No value of an application (a setting, a private value, a template's text
    or argument) may contain `HP_TERMINAL_SESSION=` or `HP_TASK_RUN=`: the clean-up finds what a session or a task run
    started by that text, so a component that carried it could have its own programs killed (`ADR-0041` §4). Other
    `HP_` or `PHP_` text is accepted. A new value is refused with its reason. A value made of two private values (an
    environment secret of the extended format) is checked once joined too: when the two together form a mark, the
    action that creates the component's container (install, **Reinstalla**, upgrade, rollback) fails with a generic
    reason, and the executor logs one line with `"event":"app_stack_env_mark_refused"`, the application and the
    component, never a value (`journalctl -u hp-docker-executor`); the customer replaces one of the two private
    values, then presses **Reinstalla**. A setting saved before this rule that holds such text leaves a stored plan that
    holds it in an environment value. That application still opens: its page and its health show, and so does the
    preview of a deploy (the page prints no environment value, only the setting as the customer typed it, so the
    customer sees which value to replace). What runs it stays shut: **Avvia** and **Riavvia** fail with
    `STACK_TEMPLATE_INVALID` (the deployment's problem in the history), a deploy that keeps the value is refused on that
    setting (`STACK_PARAMETER_INVALID`), and a way back to that revision is refused (`revision_unusable`). To correct
    it, the customer gives the setting a new value and deploys: that makes a new revision without the mark, and a
    start works again once it is the current one. That deploy is compared with the stored plan like any other deploy;
    if it fails once the new containers are being created and before the addresses are published, the marked revision
    stays the applied one, the containers it created for the changed components are removed and the application is
    `failed`, as after any failed deploy (a failure while publishing the addresses applies the new revision and leaves
    it `degraded`); the new revision stays the one asked for and the customer presses **Reinstalla** once the cause is
    fixed. A private value saved before this rule that holds such
    text is replaced from the application's page. Applications were first switched on in release 0.10.0, so none is
    expected. To give up on one, stop the application or delete it (procedure 3).

## 15. WordPress: upgrade installed applications to version 2

Version 2 of the built-in «WordPress in contenitore» template (`atv_wordpress_mariadb_2`, `ADR-0036` §8.3) fixes two
faults of version 1 (`atv_wordpress_mariadb_1`). WordPress keeps the address it was installed from, so another web
address of the application answers with pages, styles and a login form that point to the first one. And uploads stop
at 2 MB.

1. **What changes.** Only the WordPress component. It takes the address from each request (`WP_HOME` and
   `WP_SITEURL`, set in `wp-config.php` through `WORDPRESS_CONFIG_EXTRA`), and its web server accepts uploads and forms
   of up to 64 MB. The database component, the data areas, the web addresses and the generated passwords stay as they
   are. Version 1 itself is not changed.
2. **When it arrives.** The first start of `hp-api` after the update adds version 2 and makes it the template's default,
   unless an administrator had made a version of their own the default: that choice stays, until an administrator
   presses **Rendi predefinita** on version 2 in **Modelli**. When an administrator had already added a version 2 of
   their own, the built-in one is number 3. The template's description changes only if nobody edited it. Check:
   ```bash
   cd / && sudo -u postgres psql -X -d hosting_panel -c "select t.default_version_id, v.id, v.version_number from app_templates t join app_template_versions v on v.template_id = t.id where t.id = 'atpl_wordpress_mariadb' order by v.version_number"
   ```
3. **Installed applications need the upgrade.** An application installed with version 1 keeps it until a customer
   owner or a hosting administrator of its organisation presses **Aggiorna alla versione 2** (or the number above) on
   the application's page and confirms. Nothing upgrades it automatically, and that button is the only notice the customer gets. The review
   shows the WordPress component modified and restarted, nothing else changed and no value to enter; the application
   does not answer for a few moments while WordPress restarts. Unless a **Reinstalla** already did it, the upgrade
   also replaces the database container once (procedure 8a); its data stay. **Torna alla versione 1** brings the old
   behaviour back.
   The applications still on version 1:
   ```bash
   cd / && sudo -u postgres psql -X -d hosting_panel -c "select id, organization_id, name, status from app_stacks where template_version_id = 'atv_wordpress_mariadb_1' and status <> 'deleted' order by id"
   ```
4. **What it does not change.** Addresses written inside posts and pages (links, images) keep the old name: WordPress
   stores them in the content. The customer changes them in WordPress.

### 15a. WordPress: version 3 says the application sends no mail

Version 3 of the built-in «WordPress in contenitore» template (`atv_wordpress_mariadb_3`, #176) changes only the
template's description. It now says, before the installation, that the application sends no mail by itself and that lost-password
mail, new-user mail and form notices need a mail plugin connected to the customer's own mail account, and that the domain
is connected after the installation, behind a password that comes off once the setup is done (#51). The application's
page shows the same note for every application made from this template (the note is not tied to a version). The
managed WordPress site is not touched: it keeps its own mail path through the panel's relay (`ADR-0018`), and the
applications do not use that relay (`ADR-0018` §4).

1. **What changes.** Nothing that runs. Version 3 has the same components, data areas, web addresses and passwords as
   version 2, so its review shows no component changed and nothing restarted. The upgrade replaces no container,
   except one built by an earlier release of the panel, which every deploy replaces (§8a).
2. **When it arrives.** Like version 2: the first start of `hp-api` after the update adds it and makes it the default
   when the current default is a built-in version, and the description follows unless an administrator edited it. The
   check of step 2 of procedure 15 lists it as the newest version.
3. **Installed applications.** Each is offered **Aggiorna alla versione 3** and may ignore it: the note on its page is
   shown either way. An application on version 1 or 2 can be upgraded straight to version 3 with the same review as
   procedure 15 (version 1 still modifies and restarts the WordPress component).

## 16. Administrator: an old audit row may still hold a piece of a database password

For a server that was installed before the audit repairs. When a site job failed, the audit row of that job kept the
tail of the job's output in `details.outputTail`. MariaDB quotes the SQL it refuses, so a row written before the
repairs can hold a piece of a site's database password. A row cannot be changed or deleted (a trigger keeps the audit
append-only), so the panel masks such text when the row is read: the administrator's audit read
(`GET /v1/admin/audit`, permission `audit.read`) replaces the password in `IDENTIFIED BY '…'`,
`IDENTIFIED WITH <plugin> BY '…'`, `PASSWORD('…')` and `SET PASSWORD … = '…'` in every text of `details`, and `--password=…`,
`-p…` and `MYSQL_PWD=…` in `details.outputTail` only (in another text a word like `-print` is not a password), with
`[REDACTED]`, up to the closing quote or to the end of the line when the quote was cut off. It cannot find a piece
cut out of the middle of a password with no statement around it. This check lists the rows that may hold one; it only
reads, and it is wide on purpose (`-p` followed by any character also matches an option such as `-prod`):

```bash
cd / && sudo -u postgres psql -X -d hosting_panel -c "select id, action, timestamp from audit_events where details->>'outputTail' ~* '(identified +(with +\w+ +)?by|password *\(|--password|-p[^ ]|mysql_pwd)' order by timestamp"
```

1. **No row:** nothing to do.
2. **A row:** read it the way an administrator does, from the row's `timestamp` to one second later, with its `action`
   (`GET /v1/admin/audit?action=<action>&from=<timestamp>&to=<timestamp + 1 s>`), and look at `details.outputTail`.
   Do not copy the text into an issue, a chat or a log.
   - It shows `[REDACTED]` where the statement was and nothing else that looks like part of a password: the mask did its
     job, nothing more to do for that row.
   - A piece of a password is still visible: that is the case for the fallback of issue #304 (the read returns the exit
     code and the step and blanks `outputTail`). Treat that site's database password as seen by every administrator who
     could read the audit, and report the row's `id` (not its text) on the issue.

## 17. Administrator: import a Compose file that uses anchors, merge keys or block scalars

A Compose file often writes a shared part once, with an anchor (`&name`), and uses it again with an alias (`*name`) or
a merge key (`<<: *name`), and writes a command or a value over several lines as a block scalar (`|` or `>`). **Importa
da Compose** in **Amministrazione › Modelli** reads all of them (`ADR-0036` §2.8). The draft and the report are the ones
the same file gets when it is written out: every alias is replaced by a copy of its value, a merge key by the keys it
brings in, a block scalar by its text. The usual `x-...` block that holds the anchors is dropped with a `KEY_DROPPED`
line, as any `x-` key. The draft itself never has an anchor, an alias, a merge key or a block scalar: a template source,
in the editor or through the API, still refuses all four. Nothing is stored by the import.

1. **What is read.**
   - An anchor in front of a whole value after `key:` or `-` (`&name`, 1 to 64 letters, digits, `_`, `-` or `.`), and an
     alias to it (`*name`) in a block or in a flow collection. An alias names an anchor written earlier in the file and
     complete; a later anchor of the same name, written once the earlier value is complete, replaces the earlier one for
     the aliases after it. A name is **open** from its `&` until its value is complete: inside that value no alias and no
     anchor may use it, even when an earlier anchor already has the name (Compose refuses the first as a value that
     contains itself, and reads the second another way than a plain reading of the file would).
   - `<<` with one mapping (`<<: *base`, or one written there) or a list of mappings (`<<: [*a, *b]`). A key the mapping
     writes itself wins over a merged one; between two merged mappings, the first of the list wins. The merged keys stand
     where `<<` stands.
   - `|` (keeps the line breaks) and `>` (folds a line break between two ordinary lines into a space), each with `-`
     (no final line break) or `+` (keeps the final ones) and an indentation digit from 1 to 9, as YAML 1.2 says.
2. **A file that expands too far is refused whole.** The file is read after the aliases are expanded, within the
   limits of every template: 4096 values and keys, 16 levels of nesting, and at most 256 uses of an alias. Over a limit
   the report has one refusal, `YAML_EXPANSION_TOO_LARGE`, with the line of the alias that went over, and there is no
   draft. The size of the answer never depends on how the aliases fan out. Write the repeated part out, or use fewer
   aliases.
3. **A refusal that says `YAML_UNREADABLE`.** The line gives the reader's code, the line and the column, then a
   sentence for the codes below. Nothing is guessed: a construct the importer cannot read as the file means is refused.

   | Code | Cause | What to do |
   | :--- | :--- | :--- |
   | `ALIAS` | The anchor is not written before the alias, is not complete yet (an alias inside the value it names, also when an earlier anchor has the same name), or the alias has no valid name or has an anchor of its own. | Write the anchor first, or the value out. |
   | `ANCHOR` | An anchor with a bad name, in front of a key, in a flow collection or on the whole document, two anchors on one value, or an anchor inside the value of an anchor of the same name. | Put it after `key:` or `-`, in front of the whole value, and give each anchor its own name. |
   | `MERGE_KEY` | The value of `<<` is not a mapping or a list of mappings, or `<<` is written in quotes. | Merge a mapping, or write the keys. |
   | `BLOCK_SCALAR` | Text after the header, a digit of `0`, a block scalar as a key, in a flow collection or as the document, or a blank line before the text with more spaces than the text. | Use `|` or `>`, at most one of `-` and `+` and one digit 1 to 9, and the text indented under its key. |
   | `TAG` | Any tag: `!reset` and `!override` of Compose, `!!str`. | Remove it and write the result of the tag. |
   | `TOO_DEEP`, `TOO_MANY_NODES` | The file goes past 16 levels (an alias counts the levels of its value too) or has more than 4096 values and keys written out. | Simplify it. |

4. **What the importer then does with the text.** The rules for a value do not change. A command written as `>` or `>-`
   is one line of plain words and is split as such (the final line break of `>` is not part of the command); a command
   written as `|` with more than one line is refused (`COMMAND_REFUSED`: write it as a list). An environment value that
   holds a line break, as a `|` block does, is dropped with `ENV_VALUE_DROPPED`; written as `|-` or `>-` on one line it
   is kept.
5. **Check.** Import the file and read the report: with the aliases in place and with the file written out, the report
   must be the same, but for the `x-` block that held the anchors. Review the draft as for any import.

## 18. Administrator: a built-in template was skipped at start

The slugs of the built-in templates (`http-cache`, `worker-storage`, `wordpress-mariadb`, `mariadb`, `postgresql`,
`valkey`) are reserved: a template an administrator creates or renames cannot take one. A server whose administrator
had created a template with such a slug before a release gave it to a built-in still holds that template. The API
then starts anyway, leaves that built-in out (no template row, no version) and writes one warning per slug:

```bash
sudo journalctl -u hp-api | grep app_template_built_in_skipped
```

The line names the slug and says that another template holds it. Nothing else is wrong: the other built-ins are
seeded, the administrator's template and its applications are unchanged, and every start repeats the warning until the
slug is free.

1. **Find the template.** In **Modelli**, open the application template whose slug is the one in the warning (the slug
   is shown on its page). The check, which only reads:
   ```bash
   cd / && sudo -u postgres psql -X -d hosting_panel -c "select id, slug, name, built_in, archived_at from app_templates where slug = '<slug>'"
   ```
2. **Rename it.** Press **Modifica dettagli** (it opens «Modifica nome, descrizione e categoria»), change the **Slug** to a free one and save. Nothing
   else refers to the slug (applications, links and installations use the template's id), so installed applications
   and the template's versions are not touched; the audit row `admin.app_template.update` names the old and the new
   slug. A slug of another template, or of a built-in, is refused with «Esiste già un modello con questo slug».
3. **Restart the API** (`sudo systemctl restart hp-api`). The seed now adds the built-in, disabled, as for any new
   installation; switch it on in **Modelli** when it should be offered. The warning is gone.
4. **If the template that holds the slug is archived,** it can still be renamed: its page offers **Cambia slug** instead
   of the edit buttons, with the slug as the only field (an archived template keeps its name, description, category and
   versions, and stays archived and disabled). Change the slug as in step 2, then restart as in step 3; the audit row is
   the same `admin.app_template.update`. A request that changes anything else of an archived template is still refused
   (`template_archived`). Do not change the row by hand.

## 19. Administrator: a large writable layer of an application

A `standard` container may write anywhere in its own filesystem (a `strict` one cannot: its root is read-only). What it
writes outside its volumes lands in the container's *writable layer*, on the server's disk. The Docker Engine cannot cap
that layer here (ADR-0036 §4, limit 1), so the panel measures it and tells the administrator. It never stops, restarts
or recreates anything because of it: recreating the component is the administrator's choice (step 4).

1. **What you see.** The Health page and the `server` group of the notification channels list
   `<application> / <component>` with the size: a warning above 2 GiB, critical above 8 GiB. Only administrators see it:
   a customer's pages show neither the alert nor a size.
2. **How old the figure is.** The panel reads each `standard` container of a running application at most every 15
   minutes, and at most two applications per minute. The alert carries the time of its last measure (`observedAt`), so
   the size may be up to about 15 minutes old.
3. **What to do.**
   1. Open the application from the alert (Open the application) and look at the component the alert names. The usual
      causes are logs, caches or uploads written inside the container instead of a volume, and a program that keeps its
      own data outside the folders the template gives it a volume for.
   2. If it keeps growing and the disk is at risk (the `disk_high` alert), ask the customer to stop the application:
      Stop on its page (the `stack.stop` operation). A server administrator has no Stop on a customer's application,
      and support access has no application action. Volumes keep their data; the web addresses stop answering until it
      is started again.
   3. Ask the customer what the application writes there. The panel cannot tell.
   4. To free the space, **Ricrea** the component (procedure 13a). The application must be running.
4. **What stopping does not do.** A stopped application keeps its container, and with it the layer, so no space comes
   back. Nothing measures a stopped application either, so its alert stays at the last size. Freeing the layer is what
   **Ricrea** does (procedure 13a, issue #352): it replaces that one component's container, and only a running
   application accepts it, so a stopped one is first started by its customer; otherwise the layer goes away only when
   the application is deleted.
5. **When the alert ends.** At the first measure at or below 2 GiB, when the component or the application no longer
   exists, or when the component is recreated (its measured size is cleared as the recreation ends, so the alert ends
   at once and a new measure follows within about a quarter hour). An application with no `standard` component left (rolled back to a version 1 template, or a component
   changed to the strict profile) has its sizes cleared at its next measure, within about a quarter hour, and the alert
   ends. A deleted application leaves no alert.

## 20. Administrator: review a draft imported from Compose

**Importa da Compose** in **Amministrazione › Modelli** gives a draft and a report, and saves nothing (`ADR-0036` §8.8,
item 11, and §4, item 6). What is generated has to be read by a person before the template is created. Only a server
administrator imports a Compose file: a customer never sees the draft, the report or a generated secret.

1. **Parameters.** Under the draft, the **Parameters** step lists every parameter of the draft with two choices.
   - **Label.** The importer labels a parameter with the name of the variable in the file (`DB_PASSWORD`), and the
     customer reads that label when the application is created. Write the one the customer should read.
   - **Filled in by.** A secret the importer generated is shown to nobody, and the customer does not know it. Choose
     **The customer fills it in** for a secret the customer must type (the key of a service the customer already
     uses); it stays a secret parameter, stored encrypted and never shown back. The default is **The platform generates
     it**. A parameter that is no secret shows **Not a secret** and has no choice.
   - **Apply** imports the file again with these choices, so what was edited in the draft by hand is lost (the page
     asks before it does). A choice that names no parameter of the draft, or one it cannot apply to, is not applied and
     the report has a `PARAMETER_OVERRIDE_UNKNOWN` line for it.
2. **The create button.** It stays off while a parameter still has the name of a variable of the file as its label,
   and the page says which ones. Write a label in the Parameters step and apply it, or in the source of the draft.
3. **A category the panel has no name for.** A category written in the header of the file that is none of the panel's
   is shown as written in the catalog. The page warns about it next to the draft: choose one of the known categories
   and press **Import again with this category**, or keep it. The new import keeps the choices of the last **Apply**.
4. **A switch or a number under a name that looks like a secret.** A variable such as `PASSWORD_AUTH_ENABLED: "yes"`
   or `PASSWORD_MIN_LENGTH: 8` has a name the template check reads as a secret's, and a plain value under such a name
   is refused. When the value is a switch (`true`, `false`, `yes`, `no`, `on`, `off`, any case, and `0` or `1`) or a
   whole number of at most nine digits, and the last word of the name is no secret word (`PASSWORD`, `TOKEN`, `KEY`,
   `COOKIE` and the like), the importer keeps it and writes `plain: true` on the entry, with one `ENV_SETTING_KEPT`
   line in the report. `plain: true` is a declaration that the value is no secret, nothing more: the template check
   refuses it for any other value, and for a name that does not look like a secret's. Read each `ENV_SETTING_KEPT`
   line and make sure the value is a setting (a number under `PASSWORD_ADMIN` is kept too, and can be a password).
   A switch under a name that ends in a secret word (`DB_PASSWORD: "1"`, `MARIADB_RANDOM_ROOT_PASSWORD: "yes"`) is
   dropped with `ENV_SETTING_DROPPED`, because it can be the secret itself: when it is a setting, add
   the entry yourself, with `plain: true`, in the source of the draft. A path, an amount with a unit (`15m`), a decimal
   and words such as `enabled` stay dropped, with `ENV_SETTING_DROPPED`.
5. **Check.** Import a file with one of each case, read the report, then create the template: the editor shows the
   `plain: true` line on the entry and the check accepts the source. In a template written by hand, `plain: true` is
   allowed only in an environment entry of a v2 template (`schemaVersion: 2`) with a `value`.

## 21. Administrator: a component whose health is checked by a command

A version 2 template may check a component's health with a command run inside its container (`kind: exec`, `ADR-0036`
§2.12), as the MariaDB image of the WordPress template can with `healthcheck.sh`. The command is written in the
template and nobody else can set it: the panel sends it to the executor from the validated template version of the
installed revision, never from a plan or a customer request. The executor runs it with no user, no working directory,
no terminal and no input, and reads only how it ended: exit code 0 is `passed`, anything else is `failed`. What the
command prints is read and thrown away, never stored, logged or shown.

1. **What you see.** The component reads `healthy` or `unhealthy` on the application page like any other check; the
   source of its last reading is `exec`. A command runs at most once every `intervalSeconds`, never two at the same
   time in one container; between two runs the page keeps the last result.
2. **`failed` and the cause.** A check that ends with a non-zero code, that exceeds its `timeoutSeconds` (the executor
   then kills it), that cannot start, or whose command is missing from the request, reads `failed`. The panel does not
   say which: read the component's log (procedure 13) and run the command by hand with the administrator's terminal
   (procedure 14).
3. **An image without `/bin/sh`.** The executor kills a command that outlives its limit with a small shell script, so
   it never starts a command in an image that has no `/bin/sh` (a `scratch` or distroless image): the check reads
   `failed` for as long as the container runs. The fix is in the template, not in the panel: publish a version whose
   check for that component is `tcp` or `http`, or whose image has a shell, then upgrade the application.
4. **A command that does not stop.** If the executor cannot confirm that it killed a command, it starts no other one
   in that container and the component reads `failed`. At the next check that is due (one interval later, never at each
   read of the page) it tries the clean-up again before anything else; when the clean-up answers, or the container is
   gone, the checks resume by themselves, so a stalled container engine that recovers needs no action. If the clean-up
   keeps failing the component stays `failed`: **Riavvia** starts the container again and the checks resume.
   A single run, from its clean-up to its end, is bounded by a deadline of 40 seconds (the kill after it has 10 more),
   so a slow container engine never holds the read of the application status for longer than its 60 seconds: a check
   that does not finish in time reads `failed`, as one that exceeded its `timeoutSeconds` does.
5. **Version 1 templates and Compose imports.** A version 1 template cannot have an `exec` check (it is refused when
   published). The Compose importer keeps a `CMD` command that is not a shell as an `exec` check and says so in its
   report (`HEALTHCHECK_KEPT`); a `CMD-SHELL` check, a command with a `$` or an HTTP client on a local address is turned
   into a `tcp` or `http` check as before.
6. **Downgrade.** `hp-update --allow-downgrade` exits with **code 8** when the target release does not list the feature
   `app-health-exec` and either a template version has a service with an `exec` check, or the plan of a revision of an
   application that is not deleted has a component with one: an older release refuses the kind, so such an application
   would lose its observed health, its actions would fail on a plan that release cannot read, and the version would turn
   invalid. Template versions are never deleted, so the only way back is `--allow-feature-loss` (the data stays
   unreachable until the panel is upgraded again). See them:
   ```bash
   cd / && sudo -u postgres psql -X -d hosting_panel -c "select v.id, t.slug, v.version_number from app_template_versions v join app_templates t on t.id = v.template_id where v.compiled_schema @> jsonb_build_object('services', jsonb_build_array(jsonb_build_object('healthcheck', jsonb_build_object('kind', 'exec'))))"
   cd / && sudo -u postgres psql -X -d hosting_panel -c "select s.id, s.name, r.revision_number from app_stack_revisions r join app_stacks s on s.id = r.stack_id where s.deleted_at is null and r.plan @> jsonb_build_object('components', jsonb_build_array(jsonb_build_object('healthcheck', jsonb_build_object('kind', 'exec'))))"
   ```
   The automatic rollback of a failed update stays ungated: no migration changed.

## 22. Administrator: images from a registry that asks for a login

An image of a private repository (on `ghcr.io`, on a company registry, or a private repository of Docker Hub) is
downloaded only with a login. **Amministrazione › Accessi ai registri** keeps one login per registry host (`ADR-0036`
§8.12). Only a server administrator sees the page and its routes (`/v1/admin/registry-logins`), and only where
application templates are on (`applicationTemplatesAvailable`, see "Scope and limits"). Where it is `false` the menu has
no **Accessi ai registri** entry, the page opened by its address shows only the notice that application templates are not
enabled on this server, and every route answers `NOT_SUPPORTED` (`STACK_UNSUPPORTED_FEATURE`) to a server administrator
and writes nothing, no login and no audit row; a customer gets the usual `403`. A template, a plan, a
revision or a customer never names a login: the server picks the one whose host starts the image name, and sends it
only on the two calls that need it, the download of the image and the lookup of its digest (the Compose import and the
test below). The token is stored encrypted with the secrets key and is never shown again, not even to an administrator;
it is in no answer, no log, no audit row and no environment of an application.

1. **Which host a login is for.** The host is the part of the image name before the first `/`, when it looks like a
   registry (it has a dot or a port, or it is `localhost`): `ghcr.io/acme/app:1.4` is on `ghcr.io`,
   `registry.example.com:5000/app@sha256:...` on `registry.example.com:5000`. A name with no registry part, as `nginx` or
   `acme/app`, is on `docker.io`, and so is `index.docker.io/...`: type `docker.io` for Docker Hub (the page refuses `index.docker.io`). Write the host
   in lowercase, with no `https://`, no path and no capital letter. The host must be a public registry name, as for every
   image of a template: an IP address, `localhost`, a name on a private network and this server are refused.
2. **Add a login.** In **Accessi ai registri** fill **Registro**, **Nome utente** and **Token o password**, then press
   **Aggiungi accesso**. Use a token that can only read (pull) the repositories the templates need: a personal access
   token with `read:packages` on `ghcr.io`, a read-only access token on Docker Hub. A second login for a host that already
   has one is refused («Esiste già un accesso per questo registro»): replace it instead.
3. **Test it.** **Prova** on the row asks for one image of that host, with its tag and without a digest
   (`ghcr.io/acme/app:1.4`). The server asks the registry for that image's digest with the login, as the Compose import
   does, and downloads nothing. The page shows the digest, which you can compare with the one the registry shows. A
   registry that refuses the login and a registry that does not know the image look alike on purpose («Il registro non ha
   accettato questo accesso, oppure non conosce l'immagine»): check the user name, the token (its scopes and its expiry) and
   the image name. An image of another host is refused by the page before anything is sent.
4. **Use it.** Write the template with the image pinned by digest as for any image (`ADR-0036`), or import the Compose
   file: the lookup of a tag uses the login of the image's host, and an image the registry does not give to that login is
   refused in the report, by name. Nothing else changes for the customer: **Installa** and **Reinstalla**, like an
   upgrade or a rollback, download the image with the login when it is not on the server yet; **Avvia** and **Riavvia**
   download nothing. An image already on the server is not downloaded again, so replacing or removing a login changes
   nothing for it.
5. **Replace the token.** **Sostituisci** asks for the user name and the new token; the host does not change (to change
   it, remove the login and add another). Use it when a token expires or is revoked. The old token is discarded. The
   audit row is `admin.registry_login.update`, with the id and the host.
6. **Remove a login.** **Rimuovi** is allowed even when published templates still have an image on that host, and asks to
   confirm with the number of published template versions that do (the default version of each enabled, not archived
   template). Nothing changes in silence: the templates stay as they are, running applications keep running, and the next
   install, update or reinstall of those versions fails at the download with the closed pull error, which an operation shows
   as `STACK_IMAGE_PULL_FAILED` (`DOCKER_ENGINE_UNAVAILABLE` to the API client) with the same fixed text as for any failed
   download: the customer is not told that a login existed. Add the login again (or disable the templates) to restore it.
7. **The audit.** `admin.registry_login.create`, `.update`, `.remove` and `.test` name the id of the login and its host
   (the test also says whether it worked), never the user name or the token. The check, which only reads:
   ```bash
   cd / && sudo -u postgres psql -X -d hosting_panel -c "select registry_host, username, created_at, updated_at from registry_logins order by registry_host"
   ```
   The token is in no column you can read: the `token_*_base64` columns are ciphertext bound to the row.
8. **When a download fails with a login saved.** Read the history line of the operation and the
   executor's journal (`sudo journalctl -u hp-docker-executor`, which never holds a token or a registry's answer). Then,
   in this order: test the login with the very image (step 3); check that the host of the login is the host of the image in
   the template (the executor refuses a login whose host differs from the image's before it calls Docker, with the same
   closed error); replace the token (step 5). A second account of the same registry cannot be added: there is one login per
   host, so the token must be able to read every private repository the templates use on that host.

### 22a. Verify the login on a real server (not yet done)

Nothing in the repository pulls from a real private registry: the acceptance scripts download no image, a private
registry needs a token only its owner can give, and the local test registry is refused by the rule that a registry must
be a public name. The tests cover the contracts, the database, the executor (a fake Docker Engine that records the
headers and the paths of the two calls), the API and the page. **What nobody has verified is that Docker Engine 29 accepts
`X-Registry-Auth` with a real registry's token on `/images/create` and on `/distribution/<image>/json`, and how the Docker
Hub limits count a pull with an account.** The owner runs the steps below once, on a test server, with a private image he or
she owns and a read-only token, and writes the result in `docs/security/hcp-spec-005-acceptance-report.md` and in the
«Non provato» line of `ADR-0036` §8.12.

1. **Prepare.** A private repository with one small image (a tag and its digest, which you read in the registry's page), a
   read-only token for it, and a test server with the panel. Read the token without writing it in the history or the process
   list: `read -rs TOKEN` (the commands below never put it on a command line). Do not run `docker login` on the server: the
   point is that the panel needs no stored credentials.
2. **Before the login.** In **Modelli**, create a draft with one component that has the private image pinned by digest, and
   publish it; install it for a test customer. Expect the installation to fail at the download with `STACK_IMAGE_PULL_FAILED`
   (the registry says «unauthorized» or «denied», but its answer is never shown: the panel shows the fixed text). If the image is public, or
   already on the server, the step proves nothing: remove it first on this test server only
   (`docker image rm <repository>@sha256:<digest>`; the only place this runbook asks for it, and never for an image an
   application of the server uses).
3. **The test.** Add the login in **Accessi ai registri** and press **Prova** with the image and its tag. Expect «L'accesso
   funziona» and the digest you read in the registry. Then press **Prova** with the right image and a wrong token
   (**Sostituisci** first, then back) and expect «Il registro non ha accettato questo accesso»; expect the page to refuse an
   image of another host before sending it.
4. **The download.** Press **Reinstalla** (or install again) for the test customer: the image is downloaded and the
   stack starts. On the server `sudo docker image ls --digests <repository>` shows the image with the digest of the
   template. If the Engine refuses the header with a login that the registry accepts on its web page, stop and record the
   Engine's error (it is in the executor's closed answer only as `STACK_IMAGE_PULL_FAILED`; run the same request by hand
   with `curl --unix-socket /var/run/docker.sock` and an `X-Registry-Auth` header made on the spot, never from a file in the
   repository).
5. **No credential is left.** On the test server, none of these may hold the token. With `TOKEN` set as in step 1:
   ```bash
   sudo journalctl -u hp-api -u hp-docker-executor --since "-1 hour" | grep -c -F -f <(printf '%s' "$TOKEN")
   sudo grep -rIl -F -f <(printf '%s' "$TOKEN") /etc/hosting-panel /var/lib/hosting-panel/ingress 2>/dev/null | head
   sudo test ! -e /root/.docker/config.json && echo "no docker config written"
   cd / && sudo -u postgres pg_dump -d hosting_panel | grep -c -F -f <(printf '%s' "$TOKEN")
   ```
   Every count is `0`, nothing is listed, and Docker has written no `config.json`. (The Docker Engine does not keep an
   `X-Registry-Auth` after the request.) Then `unset TOKEN`.
6. **Remove it.** Press **Rimuovi**: the confirmation says one published template version uses this host. Confirm, remove
   the image from the test server as in step 2, and press **Reinstalla**: it fails at the download with
   `STACK_IMAGE_PULL_FAILED`. Add the login again and the download works.
7. **Docker Hub only.** With a private repository of Docker Hub, or an account only to lift the anonymous limit: add `docker.io`
   as the host, run step 4 once, and read the account's pull count on Docker Hub (its usage page): the pull
   must be counted for the account, where an anonymous pull is counted for the server's IP. This is the one thing that
   cannot be read on the server.
8. **Write the result.** In the acceptance report and in the «Non provato» line of `ADR-0036` §8.12, with the date, the
   Engine version (`docker version`) and what was seen at each step. Until then the line stays.

## 23. The application's own address in a template

A template reads the address of its application in an environment value with `${HP_APP_HOST}` (the host, `shop.example.org`)
and `${HP_APP_URL}` (`https://` and the host). Only a v2 template can, and only in the environment of a component: a
command, a task command and a v1 template refuse them as unknown variables. A Compose file imported by an administrator
(procedure 17) gets them from `SERVICE_FQDN_<name>` (the host) and `SERVICE_URL_<name>` (the URL). The value is the
**primary address** of the application, one per application, not the address of one component. Design record:
`docs/architecture/adr/0036-extended-application-format.md` §8.13 and `docs/architecture/adr/0037-application-routing-options.md` R14.

1. **Which address is the primary.** The first address that does not redirect; of several added in one request, the first of
   the request. A customer owner or a hosting administrator of the organisation (`app.update`) chooses another one on the
   application page, **Rendi principale** next to an address (the `PATCH` of the address with `primary: true`); an address that
   redirects cannot be chosen, and the primary cannot be made to redirect. When the primary is removed, the oldest address left
   that does not redirect and is not being removed takes its place; with none left, the application has no primary. The page
   marks the primary and offers the choice only for an application whose installed template reads the address
   (`readsAddress` in its detail); for any other the mark is kept all the same. The check, which only reads:
   ```bash
   cd / && sudo -u postgres psql -X -d hosting_panel -c "select stack_id, hostname, is_primary, redirect_to_domain_id is not null as redirects, removal_requested_at is not null as removing from app_stack_domains order by stack_id, created_at"
   ```
   More than one marked address for a stack cannot exist (a unique index refuses it).
2. **What the value is.** The host of the primary, whatever the state of its DNS or its certificate: the application is told
   its address as soon as the customer has it, not when the address answers. With no primary both values are the empty string.
   The list of the applications, the administrator's list and the administrator's page of an application name the same
   primary as the page of the application marks, whatever the state of its DNS.
3. **A change of the primary restarts the application.** Adding the first address, choosing another one and removing the
   primary of an application that reads the address queue a `stack.deploy` of a new revision in the same transaction as the
   change (idempotency key `addr_<uuid>`, audit row `app.stack.deploy` with `trigger: "address"`). The components whose
   environment holds the value are recreated with the new one; the others are not touched. The page says so where the address
   is added, chosen or removed. Adding a second address, removing an address that is not the primary and changing the
   options of an address queue nothing of this kind (the routes follow as in procedure 10).
4. **When the change is refused.** The value cannot wait for a start that reads the plan as it is, so the change is refused,
   and nothing is written, when no deploy can carry it: `409 RESOURCE_LOCKED` while another action or a run of a task is in
   progress on the application (the customer tries again when it ends), and a refusal that names the status when the
   application is stopped (start it first). An application that failed or is of unknown state, with no action in progress,
   takes the change and its deploy is queued as for a running one: a template that was installed without an address exits on
   the empty URL and settles failed, and its first address is what repairs it. Not when its last action was a stop (one
   that failed, or whose answer was lost): the deploy would start what was stopped, so the change is refused with the
   status. An application that was never installed takes
   the address and queues nothing, its first deploy reads it. An installed version that no longer compiles keeps the earlier
   behaviour: the address is changed and no revision is queued.
5. **Install, redeploy, upgrade, way back.** Each of them reads the primary when it compiles, so a new revision always has the current
   address. A version that was unpublished since can still be redeployed when the new plan differs from the running one
   only in private values or in the address.
   A return to a previous version (rollback) of an application whose template reads the address is built again with the
   primary address of today: the plan of the review (**Piano**) and the revision it queues carry the current host, never
   an address the application has since removed. Every other part of the revision, the private values it pinned
   included, is restored as it was. A template that does not read the address queues the stored plan as it is.
6. **An install racing a change of the address.** A template that reads the address, when an install, redeploy, upgrade or
   way back queues a new revision, reads the primary again under the lock of the application; when it is no longer the one
   the plan was compiled with, the request is refused with "review them again" (`plan_changed`), nothing is queued, and the
   next try builds the plan with the address of today. A template that does not read the address, and a redeploy that
   queues no new revision, are never refused for this.

## 24. Administrator: an application is down, or the certificate of its address fails

An application that is down, and an address of an application whose certificate cannot be issued or renewed, raise an
alert like a site does (issue #356). The alert is on the server administrator's **Stato** page and in the `availability`
and `certificates` groups of the notification channels. It is also told to the application's own organisation (its
channels in `/account/notifications`, the `availability` and `certificates` groups), and never to another one. The
panel only reads and tells: it starts, stops and renews nothing because of it.

1. **`app_stack_down`, status `failed` or `degraded`.** The application page shows `failed` or `degraded` for 5 minutes
   or more (the grace of a site, `SITE_CONTAINER_DOWN_GRACE_MS`). Its status is the one the customer sees, not the stored
   one (procedure 1, step 2). A component counts as essential when an address's target depends on it, directly or
   through `dependsOn` (a stopped database behind WordPress makes it `failed`); a component that nothing behind an
   address needs (a cache that is not in use) leaves the application `degraded` at worst. `failed` is critical,
   `degraded` is a warning. The time is when the trouble of the first component that is not healthy began. A component that
   goes up and down (a health check that fails every other minute) does not restart the count: the alert is raised once,
   after the 5 minutes, and stays open through the healthy moments with the same time. It ends only when the application
   has been healthy for 2 minutes (`SITE_RESTART_QUIET_MS`, the quiet period of a site's container). A blip shorter than the
   5 minutes raises nothing.
2. **What to do about `failed` or `degraded`.** Open the application from the alert (**Open the application**), read the
   health of each component and its log (procedure 1, and procedure 13 for the administrator's view), and if it does not
   recover ask the customer to restart it: **Riavvia** on its page. A server administrator has no start or stop on a
   customer's application.
3. **`app_stack_down`, status `stopped`.** The application is stopped and nobody asked. A backup or a restore of a running
   application stops it and queues its start again when it ends; if that start was never queued (the action's result
   was not recorded, the operation was closed by hand), the application stays stopped. A person's **Arresta** is not
   an alert: only the last stopping action being a backup or a restore, with no start queued and no **Arresta** after
   it, raises it. Check the application's backups (procedure 11), then ask the customer to start it (**Avvia**).
   Critical, with the time at which that backup or restore ended.
4. **What does not raise it.** An application being deployed, updated, stopped, started or queued, one whose components
   have not been read for 5 minutes (`unknown`), one that was never installed (no version applied) and a deleted one.
   An alert that is already open stays open through such a moment and ends when the application has been healthy for
   the quiet period (point 1).

   An application stored as `unknown` is read in one of two ways. While an operation is open on it (queued, running or
   `unknown`: the **Da verificare** line of its history), it is one of these moments. Once no operation is open (the
   recovery gave up, an administrator unlocked it with `hp-break-glass`, or an interrupted stop was repaired at API start)
   the page keeps showing `unknown` until the customer acts again, but the observer keeps reading its components, so the
   alert judges it by them as it does a running one: `failed` or `degraded` after the 5 minutes, and over after the quiet
   period (point 1). A reading older than 5 minutes leaves it as it is, and so does one whose components all read `stopped` (a stop whose
   outcome could not be read ends like that, and the panel cannot tell it from a start that never ran): it raises
   nothing. So an alert on an application whose page says
   `unknown` is not a mistake: read its components (procedure 1) and ask the customer to act, **Avvia** or **Riavvia**.
5. **`app_certificate_expiring` and `app_certificate_not_issued`.** The rules of a site's `certificate_expiring` and
   `certificate_not_issued`, over the addresses of the applications (an address being removed does not count). The
   alert names the address and the application; the message gives the cause when there is one. Check that the address
   points to this server and that port 80 is open; a record at the customer's domain provider is for the customer to
   correct.
6. **Read-only checks.**
   ```bash
   cd / && sudo -u postgres psql -X -d hosting_panel -c "select s.id, s.name, s.status, c.component_key, c.health, c.updated_at, c.unhealthy_since from app_stacks s join app_stack_components c on c.stack_id = s.id where s.deleted_at is null and s.status <> 'stopped' and (c.health <> 'healthy' or c.unhealthy_since is not null) order by s.id, c.component_key"
   cd / && sudo -u postgres psql -X -d hosting_panel -c "select d.hostname, d.cert_status, d.cert_problem, d.cert_attempts, d.cert_expires_at from app_stack_domains d where d.removal_requested_at is null and d.cert_status <> 'active' order by d.hostname"
   ```
   In `app_stack_components`, `updated_at` is the time of the last change of health (the observer writes it only when the
   health changes, and a deployment writes it when it settles). `unhealthy_since` is the start of the trouble the alert
   counts from: the first reading of `unhealthy`, `missing` or `stopped` sets it, a component that goes up and down keeps
   it, and the first healthy reading after 2 minutes of health clears it. So the alert's time is the oldest
   `coalesce(unhealthy_since, updated_at)` among the components that are not healthy, or that were and have been healthy
   for less than 2 minutes; a row from before the column has no `unhealthy_since` and is dated by `updated_at`. Only the
   observer's readings between operations set it. What an operation writes (the readiness polls, the end of a stop, a
   start, a restart, a deploy, an update, a rollback or a recovery, and the stop of a backup or a restore) never sets it
   and clears it for every component written, so a start after a long stop is not counted from the stop: an application
   that was stopped and is healthy again shows an empty `unhealthy_since` and no alert.
7. **Downgrade.** An older release does not know these three kinds, and nothing needs a gate or an exit code: it does not
   stop. A row of an announced alert of one of them (`notification_channel_alerts`) is forgotten by the older release
   without a message and without an error, because it has no group for the kind. A queued message that holds only such
   events is dropped. One that mixes them with known events goes out on the webhook and Telegram channels with the word
   `undefined` as the title of the unknown event, and the mail relay refuses it (`mail_refused`); it ends `failed` after
   the retry window (60 minutes). The stored `kind` is plain text, so nothing refuses the row. Migration `0043` adds one
   nullable column, `app_stack_components.unhealthy_since`: it is additive and the older release ignores it (its
   inserts and updates do not name it), so it needs no gate and the automatic rollback of a failed update stays ungated.
   The older release does not write it either, so after a downgrade and an update again a start stored before can be
   stale: the first `app_stack_down` of such an application can come early, once. The first end of an operation of the
   application, or 2 minutes of health, clears it; nothing is written at startup to correct it.

## 25. Administrator: open the files of an application's volume

A file manager on one volume of a customer's application, for a server administrator only (`ADR-0045`). It is the file
manager of the sites (`ADR-0019`) on a different place: the volume of an application, opened **only while every
container of the application is at rest**, reads included. A customer, an organisation owner, an API key and a support
visit get nothing here.

1. **Open it.** On the application's page (procedure 13), the **File** section, between the logs and the backups. The
   application has to be stopped first: **Ferma** on the customer's page (a server administrator has no Stop of their
   own; procedure 19 step 2). While it is anything else (running, degraded, starting, stopping, deploying, updating,
   failed, unknown, draft) the section only says so and offers nothing; reload the page after the stop. With several
   volumes a choice appears, with one it does not.
2. **What it does.** List, download, upload (in chunks), new folder, move (rename) and delete, with the limits of the
   sites: 2 GiB a file, 1 GiB left free on the disk, 5,000 entries in a list, 100 paths in one delete. There is no zip,
   no unzip and no SFTP link. Every file belongs to whoever owns the volume's top folder, whatever user the
   application's image runs as. A name holding a control character (a tab, a newline) is not listed (issue #362):
   inside a folder it goes when the folder is deleted; at the top of the volume the panel cannot reach it, so it
   stays until the application itself removes it.
3. **What it never has.** The helper container (`hp_appfiles_<stackId>_<volumeKey>`) mounts the one volume at `/files`
   and nothing of the host (memory-only folders aside, and no hidden volume), has no network, no capability (a root-owned folder runs as `0:0` with none), a read-only
   root and no label `io.hostingpanel.stack_id`: the panel never counts it as a component. It lives until it has been
   idle for two minutes, and the executor removes every one at its start.
4. **When it is refused** (the section and the API say it in words):

   | The page says | Reason | What to do |
   | :--- | :--- | :--- |
   | open its files only while it is stopped | `app_not_stopped` | The stored status is not `stopped`, `unknown` included. Ask the customer to stop it. |
   | another operation is changing it | `app_changing` | An operation or a task holds the application, or the executor found a container not at rest, a backup job or a file operation of it. Wait, then try again. |
   | the files are not available | `503` | The executor is stopped, older than the API, or Docker is unreachable: `systemctl status hp-docker-executor`. |
   | no such application or volume | `404` | An unknown, removed or another application's volume look the same. |

5. **What it blocks.** While a file operation of an application runs, its **Avvia**, **Riavvia**, deploy, removal and
   every backup or restore are refused (`STACK_BUSY`, `RESOURCE_LOCKED`), and the other way round. An idle helper blocks
   nothing: the first of those removes it and goes on.
6. **What is recorded.** `admin.app_stack.files.read` (at the first chunk), `.upload` (at the last), `.folder.create`,
   `.move` and `.delete`, on the application, with the volume's key and the relative paths cut to 256 characters,
   never a Docker name, a host path or a byte of a file:
   ```bash
   cd / && sudo -u postgres psql -X -d hosting_panel -c "select timestamp, action, actor_id, target_id, details from audit_events where target_type = 'app_stack' and action like 'admin.app_stack.files.%' order by timestamp desc limit 20"
   ```
7. **The first operation on a server that has never made a site** takes the helper's image from the registry (the
   site image, the same code a site create uses). The first request may time out after 60 seconds; the next finds the
   image.

### Check it on a real Docker

Nothing in the tests runs Docker or PHP for this (`ADR-0045` §6): do these once on a server. The script
`infra/linux/accept-app-files.mjs` makes the main of them on a throw-away application of its own (the owner of the top
folder, the six operations in several chunks, `..`, an absolute path and a planted link refused, the helper's isolation,
the count that refuses a start, the removal of the helpers; it pulls nothing, see section 9); the steps below stay for
a look by hand. Use a **stopped
application that has a data volume and no web address**: with no address it has no edge network and no routing, so the
check touches nothing outside the application. The built-in «Database MariaDB» (`atpl_mariadb`: one component `db`,
one volume `data`, no address; procedure 12) is the one meant here, installed by a test customer after the server
administrator has published it. Any other stopped application with a volume and no address, whose images are already
on the server, does as well (use its own volume key where this text says `data`).

`<vol>` is `hp_appvol_<stackId>_data` and `<mount>` is what `sudo docker volume inspect -f '{{.Mountpoint}}' <vol>`
prints. Every name the check creates (`hp-files-probe`, `note.txt`, `big.bin`, `hp-files-link`) is removed again by
step 12.

0. **The images first. Pull nothing.** The panel pulls a missing image on first use, and this check must not be the
   thing that does it. Run each line; every one prints an id:
   ```bash
   # the helper's image (the one a site create uses)
   sudo docker image inspect --format '{{.Id}}' wordpress:7.1.4-php8.4-apache
   # the application's own image (the one in the MariaDB template)
   sudo docker image inspect --format '{{.Id}}' docker.io/library/mariadb:12.3.3@sha256:4aaf88b3106382c8c18e49f0cec60267be618fc22f858c4503afb2a2555afed3
   # only for step 9 (the backup job's image)
   sudo docker image inspect --format '{{.Id}}' restic/restic:0.19.1@sha256:136600b6ff6843d61d355f7f71f460a166429f35de6fd11b568fece3c9a4d510
   ```
   `Error: No such image` for the first or the second: **stop here** (the server has never made a site, or never run
   that application); do the check on a server that has. For the third, skip step 9 and say so in the report.
1. **A stopped application.** As the test customer, install «Database MariaDB» and wait for `running`, then press
   **Ferma** and wait for `stopped`. `sudo docker ps -a --filter label=io.hostingpanel.stack_id=<stackId> --format
   '{{.Names}}\t{{.Status}}'` shows `hp_app_<stackId>_db`, `Exited`, and nothing else.
2. **Refused while running.** Press **Avvia**, and when it is `running` open the **File** section of the application's
   page (procedure 13): it only says the application must be stopped. Call the list route with the page's session:
   `409`, reason `app_not_stopped`. Press **Ferma** again.
3. **Upload, read, move, delete.** Make two files on your own machine: `printf 'hp files check\n' > /tmp/note.txt` and
   `head -c 2097152 /dev/urandom > /tmp/big.bin`; note `sha256sum /tmp/big.bin`. In the section: make the folder
   `hp-files-probe`, upload `note.txt` and `big.bin` (the second is more than one chunk), download both (the sizes and
   the `sha256sum` are the ones uploaded), open `note.txt` in the editor and save it, rename it to `note2.txt`, move it
   into `hp-files-probe`, and delete `note2.txt`, leaving the folder and `big.bin` in place. Each step appears in the
   audit query of item 6 of the first list («What is recorded»), with the key `data` and no path of the host.
4. **The owner.** `sudo stat -c '%u:%g' <mount>` and `sudo stat -c '%u:%g' <mount>/big.bin` print the same
   `uid:gid` (whoever owns the volume's top folder, the `mysql` user for this image), and so does
   `<mount>/hp-files-probe`.
5. **A planted link.** From the server: `sudo ln -s /etc <mount>/hp-files-link`. In the section, entering
   `hp-files-link`, reading `hp-files-link/hostname` and writing or deleting anything under it are refused, and
   nothing of `/etc` is listed or changed. Then `sudo rm <mount>/hp-files-link`.
6. **The helper.** While the section is open (inside two minutes of the last click):
   `sudo docker ps --filter label=io.hostingpanel.role=app_files --format '{{.Names}}'` shows `hp_appfiles_<stackId>_data`;
   `sudo docker inspect -f '{{json .Mounts}} {{json .Config.Labels}} {{.HostConfig.NetworkMode}} {{json .HostConfig.CapDrop}} {{.HostConfig.ReadonlyRootfs}}' hp_appfiles_<stackId>_data`
   shows **one** volume (`<vol>` at `/files`, read-write) and only memory-only folders besides it (`tmpfs` at `/tmp`
   and at `/var/www/html`, the folder its image declares as a `VOLUME`; **no** other volume, no hidden one), the labels
   `managed`, `role=app_files` and
   `app_files_of=<stackId>` with **no** `io.hostingpanel.stack_id`, network `none`, `["ALL"]` and `true`.
   `sudo docker ps -a --filter label=io.hostingpanel.stack_id=<stackId>` does not list it.
7. **A start with an idle helper.** With the helper still there, the customer presses **Avvia**: the application
   starts (its image is on the server, nothing is pulled), and the helper is gone
   (`sudo docker ps -a --filter label=io.hostingpanel.role=app_files` is empty). Press **Ferma** again for the next
   steps.
8. **A start during an upload.** Begin an upload of a file of a few hundred MiB over a slow link (a file of more than
   2 GiB is refused before it starts). While a chunk is being written the customer presses **Avvia**: it is refused
   (`STACK_BUSY`) and nothing starts; once the upload has ended a new **Avvia** works, then **Ferma** again. Between
   two chunks the helper is only idle, so a press in that gap removes it and starts the application: that is the
   intended behaviour, and the upload then fails on its next chunk.
9. **A backup with an idle helper.** Needs a backup destination (procedure 11 step 2) and the third image of step 0.
   Open the section, list a folder, and within two minutes the customer presses **Crea backup**: it succeeds, and the
   helper is removed first. A backup created while an upload runs is refused with `RESOURCE_LOCKED`. The application
   stays `stopped`.
10. **Restart of the executor.** Open the section, then `sudo systemctl restart hp-docker-executor`: no `role=app_files`
    container is left, and the next click makes a new helper.
11. **The program under `php -r`.** The steps 3 and 5 are also the proof that the program (about 70 KB, no open tag,
    in the exec's argv) runs under `php -r` with `declare(strict_types=1)`: if the section answers `500` or the executor
    logs `app_stack_files_helper_failed` with a non-zero `exitCode`, stop and report it with that line
    (`journalctl -u hp-docker-executor`).
12. **Clean up.** In the section delete `hp-files-probe` and `big.bin` (if step 8 left a file, delete it too);
    `sudo ls -A <mount>/hp-files-link` must print `No such file`; `rm /tmp/note.txt /tmp/big.bin` on your machine.
    Then delete the test application from the customer's page with its data destroyed (procedure 3). Afterwards
    `sudo docker ps -a --filter label=io.hostingpanel.role=app_files` and
    `sudo docker volume ls --filter name=hp_appvol_<stackId>` print nothing.
