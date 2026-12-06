# ADR 0045 — File Manager dei Volumi di un'Applicazione per l'Amministratore del Server

- **Stato:** `PROPOSTO` — le scelte F1–F10 sono del proprietario (solo l'amministratore del server, ogni volume presente, il proprietario della cartella del volume, l'immagine dell'helper dei siti, nessun montaggio dell'host, solo ad applicazione ferma, nessuno zip, le righe di audit, la sezione della pagina, nessuna migrazione); i dettagli di costruzione (§4) sono dell'agente; in attesa di approvazione
- **Data:** 2026-12-04
- **Riferimento:** `ADR-0019` (il file manager dei siti, di cui questo ADR riusa il programma e i limiti), `ADR-0035` (applicazioni: volumi, etichette, stato), `ADR-0038` (backup e ripristino: il fermo durante la copia), `ADR-0041` (terminale e log: la stessa guardia dell'amministratore); issue #75 (FEAT-25)
- **Migrazioni:** nessuna

Questo ADR dà all'amministratore del server il file manager che i siti hanno già, sui volumi di un'applicazione: sfogliare, scaricare, caricare, creare una cartella, spostare e cancellare, **solo mentre ogni container dell'applicazione è fermo**. Non dà niente di nuovo al cliente e non cambia il file manager dei siti.

---

## 1. Contesto

Un'applicazione tiene i suoi dati in volumi Docker (`ADR-0035`). Se un file va guardato o sostituito (un `config` sbagliato, un caricamento rimasto a metà, una cartella da liberare), oggi l'amministratore deve entrare nel server con SSH e usare Docker a mano, che è proprio ciò che il pannello serve a evitare. `ADR-0041` T12 lascia fuori i file: dà all'amministratore i log e il terminale, non un modo di leggere un file.

Che cosa c'è già:

- **Il file manager dei siti** (`ADR-0019`). Un container di servizio per sito (l'*helper*), senza rete e senza capability, che monta il volume del sito e il programma PHP dalla cartella dell'host in sola lettura, esegue i comandi in exec e riceve la richiesta su `stdin`. Il programma (`site-files-program.ts`) è un nucleo unico: percorsi relativi, `realpath` dentro la radice, nessun link seguito in lista, stato, cancellazione e archivio, scrittura per chunk di 512 KiB con rinomina atomica. I limiti sono quelli di `ADR-0019` §2: 2 GiB per file, 1 GiB liberi sul disco, 5.000 voci in una lista, 100 percorsi per richiesta.
- **Il nome del volume e le etichette** (`apps/docker-executor/src/app-stacks/names.ts`): `appStackVolumeName(stackId, key)` e le etichette `io.hostingpanel.*` che il motore usa per riconoscere i container di un'applicazione. Il motore e l'osservatore contano come **componente** ogni container con l'etichetta `io.hostingpanel.stack_id`.
- **Le guardie dei container di un'applicazione**: nessun avvio, creazione o rimozione mentre un lavoro di backup può girare, e nessuna copia dei dati mentre un container gira (`HARNESS.md`, `ADR-0038`). Una lettura dei file è una **copia dei dati** dell'applicazione.
- **La guardia dell'amministratore**: le route `/v1/admin/app-stacks/…` dei log e del terminale, dietro `requireServerAdmin` e `applicationStacksAvailable`.

I vincoli sono quelli di `HARNESS.md`: solo `hp-docker-executor` parla con Docker; nessun id di Docker, percorso dell'host o contenuto di un file in DTO, righe di audit, righe dell'outbox o log; nessuna dipendenza npm, programma dell'host o variabile d'ambiente nuova.

## 2. Decisioni

### F1 — Chi

Solo gli **amministratori del server**, e solo dove le applicazioni sono disponibili (`applicationStacksAvailable`). Le route sono sotto `/v1/admin/app-stacks/{stackId}/volumes/{volumeKey}/files`, dietro `requireServerAdmin` prima di ogni altro controllo, come i log e il terminale (`ADR-0041` T1). Un cliente, il titolare di un'organizzazione, una chiave API o una visita di assistenza non ottengono niente: `SUPPORT_ACCESS_PERMISSIONS` non contiene nessuna chiave `app.*`, e le route del cliente non esistono.

Perché non il cliente. Un volume può contenere un valore che il pannello ha dato all'applicazione (una password generata) e che l'applicazione ha scritto in un proprio file di configurazione. Il pannello non può saperlo, e `HARNESS.md` vieta di far leggere a un cliente un segreto generato. Per aprire i file al cliente servirebbe una dichiarazione dell'amministratore, volume per volume, nel formato dei modelli (`ADR-0036`): una decisione a parte (punto aperto, §7).

### F2 — Quali volumi

Ogni volume dell'applicazione che ha una riga `app_stack_volumes` in stato `present`. Una chiave sconosciuta, un volume `removed` e il volume di un'**altra** applicazione hanno la stessa risposta, `404`, senza dire quale dei tre sia: nessun elenco dei volumi di un'altra applicazione si ricava dalle risposte. L'elenco dei volumi (solo le chiavi) è nel dettaglio dell'applicazione (`GET /v1/admin/app-stacks/{stackId}`, `volumes`).

### F3 — Come quale utente

Ogni operazione gira come il **proprietario della cartella principale del volume** (`uid:gid`), non come un utente scelto dal pannello. Funziona per qualunque immagine, anche quelle il cui piano non fissa un utente (`runAsUser` nullo), e i file scritti hanno il proprietario che il volume già ha.

- L'esecutore legge il proprietario con un'operazione `owner` del programma, eseguita come `65534:65534` (nessuno): senza capability, e senza un diritto sulla cartella di un altro. Il risultato è tenuto finché l'helper è lo stesso.
- Poi **ogni** operazione gira con l'utente `uid:gid` indicato in exec, mai come un utente dell'immagine.
- Una cartella principale di root gira come `0:0`, **con ogni capability tolta**: root senza `CAP_DAC_OVERRIDE` non scavalca i permessi di un file di un altro utente, e quel file è rifiutato dal programma con il suo motivo, non aggirato.

### F4 — L'immagine dell'helper

La stessa dell'helper dei siti (`resolveExecutorSiteType(LEGACY_SITE_TYPE).files.helperImage`): ha PHP e il programma è provato con essa. Se manca sul server (nessun sito è mai stato creato), l'esecutore la prende con lo stesso `ensureImageAvailable` che usa la creazione di un sito. **Nessun codice di pull nuovo.**

### F5 — Nulla dell'host

L'helper di un'applicazione ha **un solo montaggio**: `appStackVolumeName(stackId, key):/files:rw,nocopy`. Nessuna cartella dell'host, nessun `docker.sock`, nessun programma montato. L'immagine dell'helper (WordPress) dichiara `VOLUME /var/www/html`, e il motore dà un volume anonimo, nascosto e senza marcatura, a ogni cartella dichiarata dove nessun montaggio sta: l'esecutore legge le cartelle dichiarate dall'`inspect` dell'immagine che già fa e mette un `tmpfs` di 4 MiB, senza `exec`, su ognuna (una cartella dentro `/files` è rifiutata), e toglie l'helper con `v=true`.

- **Il programma** è il nucleo dei siti costruito senza percorsi protetti, con radice `/files` e con una operazione in più (`owner`). Va nell'argv dell'exec, come `php <opzioni> -r <programma>` **senza** la riga `<?php`: occupa circa 70 KB, sotto il limite di 128 KiB di un argomento (`APP_STACK_FILES_PROGRAM_MAX_BYTES`), e la costruzione si rifiuta se lo superasse. La richiesta resta su `stdin`, come per i siti.
- **Il container** è quello dell'helper dei siti: nome `hp_appfiles_<stackId>_<volumeKey>`, `Entrypoint sleep infinity`, rete `none`, `CapDrop ALL`, `no-new-privileges`, radice in sola lettura, `/tmp` in `tmpfs` senza `exec`, 64 processi, 512 MiB, un CPU, nessun ambiente, nessun `User` (lo dà ogni exec), nessun montaggio in più (`extraBinds` rifiutato).
- **Le etichette** sono `io.hostingpanel.managed`, `io.hostingpanel.role=app_files` e `io.hostingpanel.app_files_of=<stackId>`. **Mai** `io.hostingpanel.stack_id`: l'helper non è un componente, e il motore, l'osservatore e le guardie dei componenti non devono contarlo.
- **Il volume** deve esistere ed essere di *quell'*applicazione, di *quel* cliente e di *quella* chiave (le sue etichette): l'esecutore non lo crea mai, e un montaggio non lo crea al suo posto.
- Un helper fermo da 120 secondi è rimosso; all'avvio dell'esecutore ogni container con `role=app_files` è rimosso, come per i siti.

### F6 — Solo ad applicazione ferma, anche per leggere

Una lettura è una copia dei dati (`HARNESS.md`): vale la stessa regola delle scritture. Il controllo dell'API è un **consiglio**; quello dell'esecutore è l'**autorità**.

- **L'API** (`app-stack-files.service.ts`) risponde `409` (`RESOURCE_LOCKED`) con il motivo `app_changing` se un'operazione tiene il blocco dell'applicazione o la coda delle attività, e con `app_not_stopped` se lo stato memorizzato non è `stopped` (`unknown` compreso: è un'osservazione vecchia, non un'applicazione ferma). Il controllo non spende niente e non chiama Docker.
- **L'esecutore** (`AppStackEngine.appStackFiles`) rifiuta con `STACK_BUSY` mentre un'altra modifica dell'applicazione gira, mentre gira un'attività, mentre un backup o un ripristino tiene la corsia, mentre un lavoro di backup è ancora in vita, e **se un container con l'etichetta dell'applicazione non è a riposo** (`APP_STACK_REST_STATES`: un componente `running`, `restarting` o `paused` basta, qualunque cosa creda l'API). L'API lo mostra con le stesse parole del suo controllo.
- **Un conto per applicazione** (`AppStackFileOps`) tiene le operazioni sui file in corso. Si prende prima del primo `await`: un avvio, un riavvio, una creazione, una rimozione o un backup che arrivano dopo lo vedono e rifiutano (`STACK_BUSY`, `RESOURCE_LOCKED`); quelli arrivati prima li vede `busy`. Prima di agire, ognuno di questi toglie gli helper **fermi** dell'applicazione: un helper fermo tiene il volume in uso. La corsia dei backup è solo guardata (presa e restituita subito): le operazioni sui file girano affiancate, e un backup è rifiutato finché una gira.
- Una rimozione dell'applicazione passa dalla stessa guardia: toglie i suoi helper fermi prima di cancellare i volumi, ed è rifiutata mentre un'operazione gira.

### F7 — Le operazioni

`list`, `read` (a chunk), `write` (a chunk, con `uploadId`, `offset`, `final`, `overwrite`), `mkdir`, `move` e `delete`. **Niente zip e niente unzip**: sono operazioni lunghe con la loro corsia, il loro registro e la loro ripresa, e l'issue non li chiede. I limiti sono quelli dei siti (§1: 2 GiB, 1 GiB liberi, 5.000 voci, 100 percorsi, chunk di 512 KiB). I percorsi sono relativi: `..`, un percorso assoluto e un link che esce dal volume sono rifiutati o non seguiti esattamente come fa il nucleo dei siti.

### F8 — Il registro attività

Ogni lettura (al primo chunk), ogni caricamento finito, ogni cartella, spostamento e cancellazione scrive una riga nella tabella che c'è già, con azione `admin.app_stack.files.read`, `.upload`, `.folder.create`, `.move` e `.delete`, sull'organizzazione del cliente e sull'applicazione. I dettagli sono l'**id dell'applicazione**, la **chiave del volume** e i percorsi relativi **tagliati a 256 caratteri** (al massimo 20 per cancellazione); mai il nome di un volume o di un container di Docker, un percorso dell'host o un byte di contenuto.

### F9 — La pagina

Una sezione **File** (`Files`) sulla pagina dell'applicazione dell'amministratore, tra i log e i backup. Riusa il file manager dei siti (elenco, caricamento, editor) con le route del BFF dell'amministratore (`/api/admin/app-stacks/{stackId}/volumes/{volumeKey}/files/…`, contenuto e scaricamento a chunk). Quando l'applicazione non è ferma **lo dice con una frase e non offre niente** (nessuna barra, nessun campo file). Con più volumi c'è una scelta, con uno no. Niente zip, niente unzip e nessun link SFTP. I rifiuti `app_not_stopped` e `app_changing` dell'API sono parole, non un errore generico. Anche `DOCKER_ENGINE_UNAVAILABLE`, `NOT_SUPPORTED` e `PERMISSION_DENIED` hanno parole per l'amministratore (`admin.appStack.files.errors`, passate al file manager come `errorText`), perché quelle del sito parlano a un cliente («il tuo sito», «contatta il tuo fornitore di hosting»); gli altri rifiuti restano quelli del file manager dei siti. Testi in italiano e in inglese, con le stesse chiavi.

### F10 — Nessuna migrazione, nessun flag

Niente di nuovo è memorizzato: i permessi sono nel codice e le righe di audit sono quelle che ci sono. La sezione segue `applicationStacksAvailable` come le altre route dell'amministratore.

### Alternative scartate

- **Aprire i file al cliente.** Serve decidere quale volume può contenere un segreto generato (F1): una scelta del formato dei modelli, non di questo lavoro.
- **Leggere mentre l'applicazione gira.** Un'applicazione che scrive mentre la si copia dà una copia incoerente, e `HARNESS.md` la vieta; una regola sola, provabile, vale più di una lettura in più.
- **Un exec dentro il container di un componente.** Ne eredita l'utente, le capability, le reti e un'immagine che può non avere nemmeno un `/bin/sh`; e i file non si aprirebbero con l'applicazione ferma.
- **Il programma in una cartella dell'host montata in sola lettura**, come per i siti. Funziona, ma allarga il montaggio: il requisito è che l'helper non veda niente dell'host.
- **Un utente scelto dal pannello (il `runAsUser` del componente).** Manca quando il piano non lo fissa, e due componenti possono non essere d'accordo.
- **Zip e unzip.** Vedi F7.

## 3. Conseguenze

- **L'applicazione va fermata** prima di aprire i suoi file, e la ferma il cliente dalla sua pagina (l'amministratore del server non ha un'azione di arresto sulle applicazioni dei clienti); mentre i file sono aperti, un avvio è rifiutato fino alla fine dell'operazione in corso. Un helper fermo non blocca niente: il primo avvio, la prima creazione o il primo backup lo tolgono.
- **Un'operazione in corso blocca un backup** (e un backup in corso blocca l'operazione), con `RESOURCE_LOCKED` per il backup, come blocca un avvio. Un backup notturno che trovasse un helper fermo lo toglie e prosegue.
- **La prima operazione dopo un'installazione senza siti** trova l'immagine dell'helper assente: l'esecutore ne avvia il pull in background (uno per immagine, con il limite di 240 secondi di `ensureImageAvailable`) e risponde subito `not_ready`, «i file di questa applicazione non sono disponibili in questo momento», senza aspettare il pull e senza tenere il conteggio delle operazioni. Un pull fallito è registrato con il solo riferimento dell'immagine e ritentato alla prossima apertura; un esecutore che non scarica immagini (le prove) rifiuta subito l'immagine mancante come non disponibile, senza `not_ready`.
- **Il proprietario dei file nuovi** è quello della cartella principale del volume, non l'utente con cui gira l'applicazione. Se l'applicazione cambia l'utente dopo, i nuovi file seguono ancora la cartella.
- **Nessuna capability**, nemmeno per root: un file di un altro utente non leggibile dal proprietario della cartella resta non leggibile.

## 4. Come è stato costruito

- **Contratti** (`packages/contracts/src/app-templates/stack-files-ipc.ts`, `packages/executor-contracts/src/stack-files-port.ts`): la richiesta firmata (`stackId`, `organizationId`, `volumeKey` più l'operazione dei siti), i risultati, la porta `AppStackFilesPort`; `AdminAppStackDto.volumes` (le sole chiavi).
- **Programma** (`apps/docker-executor/src/app-stack-files-program.ts`): `buildAppStackFilesProgram`, `buildAppStackFilesProgramArgv`; il nucleo dei siti (`site-files-program.ts`) non cambia comportamento.
- **Helper** (`apps/docker-executor/src/app-stack-files-helper.ts`): `buildAppStackFilesHelperPayload`, `AppStackFilesHelpers` (crea, riusa solo se i montaggi e le etichette sono esatti, `removeForStack`, `removeAll`, fermo dopo 120 secondi).
- **Guardie** (`apps/docker-executor/src/app-stack-file-ops.ts`, `app-stacks/engine.ts`, `backup-runner.ts`): il conto, `appStackFiles`, il rifiuto di avvio, riavvio, creazione, rimozione e backup, la rimozione degli helper fermi.
- **Adattatore, server, client e simulatore** (`docker-engine-adapter.ts`, `server.ts`, `client.ts`, `simulator-app-stack-files.ts`): la route firmata, la richiesta e il simulatore che le prove dell'API usano.
- **API** (`apps/api/src/app-stacks/app-stack-files.service.ts`, `controllers/admin-app-stacks.controller.ts`): sei route sotto `/v1/admin/app-stacks/{stackId}/volumes/{volumeKey}/files`, i rifiuti `app_not_stopped` e `app_changing`, la mappa degli errori dell'esecutore (solo frasi fisse), le righe di audit; `docs/api/openapi.yaml`.
- **Web** (`apps/web/src/lib/bff-files.ts`, `apps/web/src/app/api/admin/app-stacks/[stackId]/volumes/[volumeKey]/files/…`, `apps/web/src/components/admin/app-stack-files.tsx`, `apps/web/src/components/customer/files-panel.tsx`): l'inoltro del BFF (lo stesso dei siti, con un altro bersaglio), la sezione e i suoi testi.

## 5. Che cosa è provato

- `apps/docker-executor/test/app-stack-files-helper.test.ts`: il corpo del container (un solo montaggio uguale al volume di quell'applicazione a `/files`, un `tmpfs` su ogni cartella `VOLUME` dell'immagine e nessun volume anonimo, nessuna etichetta `stack_id`, rete `none`, `CapDrop ALL`, radice in sola lettura, `extraBinds` rifiutato, chiavi non valide rifiutate), il riuso solo con montaggi ed etichette esatti, il volume di un'altra applicazione o di un altro cliente, il proprietario letto come `65534:65534` e le operazioni con `uid:gid`, root come `0:0`, l'immagine mancante, la rimozione.
- `apps/docker-executor/test/app-stack-files-program.test.ts`: il programma sotto `php -r` senza la riga di apertura, sotto i 128 KiB, `owner`, `..` e percorsi assoluti rifiutati, un link verso l'esterno non seguito (queste prove girano solo con PHP: vedi §6).
- `apps/docker-executor/test/app-stack-engine.test.ts`: un componente `running`, `restarting` o `paused` fa rifiutare l'operazione anche quando l'API crede `stopped`; con l'attività, la corsia o un'altra modifica che girano è rifiutata; avvio, riavvio, creazione e rimozione tolgono gli helper fermi e sono rifiutati mentre un'operazione gira.
- `apps/docker-executor/test/app-stack-backup-runner.test.ts`: una copia toglie un helper fermo ed è rifiutata mentre un'operazione sui file gira.
- `apps/docker-executor/test/app-stack-files-ipc.test.ts` e `apps/docker-executor/test/app-stack-files-unreadable.test.ts`: la richiesta firmata di ogni operazione e che un risultato illeggibile di una scrittura è una risposta persa, non un successo.
- `packages/contracts/test/app-stack-files.test.ts`, `packages/executor-contracts/test/stack-port.test.ts`: i contratti e la porta.
- `apps/api/test/admin-app-files.integration.test.ts`: un cliente, un'altra organizzazione e un non amministratore non ottengono niente; `running` e un'operazione attiva danno `409` con il motivo; un volume sconosciuto, `removed` o di un'altra applicazione dà `404`; le righe di audit portano la chiave del volume e i percorsi tagliati; nessun DTO porta un nome di Docker (`findForbiddenPublicDtoKeys`).
- `apps/web/test/admin-app-files-bff.test.ts`, `apps/web/test/admin-app-files-ui.test.ts`, `apps/web/test/admin-app-stack.test.ts`: le route del BFF (sessione, CSRF e origine, i limiti del corpo), la sezione in ogni stato dell'applicazione, con uno e con più volumi, senza zip e senza SFTP, i rifiuti in parole, in italiano e in inglese; il pannello dei siti com'era (`apps/web/test/site-files-ui.test.ts`, `apps/web/test/site-files-qa.test.ts`).
- `apps/api/test/openapi-routes.test.ts`: le sei route nel contratto OpenAPI.

## 6. Non provato

- **Un Docker reale.** Tutte le prove dell'API e dell'esecutore usano il simulatore o un demone finto. La procedura 25 di `docs/runbooks/application-stacks.md` dice che cosa controllare su un server vero (un volume, un proprietario, un link piantato, `inspect` dell'helper, un avvio con un helper fermo, un avvio durante un caricamento, un backup con un helper fermo): **nessuno l'ha eseguita** a mano. Lo script `infra/linux/accept-app-files.mjs` esegue le parti principali su un Docker reale, fuori dalle prove, su un'applicazione usa e getta e senza scaricare immagini: il 2026-12-04, su una macchina di prova con Engine 29.10.0, ha superato i suoi 14 passi (l'helper con il solo volume montato e una memoria temporanea sulla cartella che l'immagine dichiara, nessun volume nascosto, nessuna rete).
- **PHP.** Su questa macchina PHP non c'è: le prove che eseguono il programma restano saltate, e che `php -r` regga `declare(strict_types=1)` e il nucleo intero non è verificato qui. Lo copre la procedura 25 e il collaudo dei siti, che esegue lo stesso nucleo.
- **Il pull dell'immagine** su un server senza siti (§3): il pull in background e la risposta `not_ready` della prima apertura sono provati solo con un motore finto; su un Docker reale non sono stati eseguiti.

## 7. Punti aperti

- **I file al cliente.** Serve una dichiarazione, per volume, di chi ha scritto il modello (`ADR-0036`), e la lettura della regola dei segreti generati di `HARNESS.md`. Non è in questo lavoro.
- **Gli avanzi di un caricamento interrotto.** Un `.htpanel-upload-*.part` rimasto in un volume non si vede e non si cancella con le sei operazioni (il nucleo dei siti lo nasconde). L'helper nuovo lo toglie con una pulizia al meglio delle sue possibilità, una volta, alla sua creazione; un file rimasto fra una pulizia e l'altra resta fino alla pulizia seguente. La pulizia toglie solo i due nomi che il nucleo scrive, `.htpanel-upload-<uploadId>.part` (l'`uploadId` di 16-64 caratteri `A-Za-z0-9_-`) e `.htpanel-archive-<16 cifre esadecimali>.part`, e solo se file regolari più vecchi di 24 h, senza seguire i link: un altro file `.htpanel-…` dell'applicazione, anche vecchio, è del cliente e resta (#419). Lo stesso nucleo fa la pulizia dei siti, che ora toglie anch'essa solo questi due nomi: prima toglieva ogni file `.htpanel-…`. Così un `.htpanel-next` lasciato da una scrittura dell'importazione di WordPress interrotta prima del cambio di nome (una copia di `wp-config.php` o di `.htaccess`) non lo toglie più la pulizia: lo toglie la scrittura seguente nella stessa cartella, o la rimozione di `.htpanel-import` quando è lì dentro.
- **Il backup senza fermare l'applicazione** (non in corso): se `HARNESS.md` ammettesse una copia a caldo, questa regola «solo a riposo» non la seguirebbe da sola.
