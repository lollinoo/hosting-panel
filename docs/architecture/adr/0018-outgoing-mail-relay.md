# ADR 0018 — Email in Uscita dei Siti: Relay Postfix con Coda

- **Stato:** `APPROVATO — Step 2c`
- **Data:** 2026-11-09
- **Riferimento:** spec `docs/superpowers/specs/2026-11-08-production-hosting-panel-design.md`, `CP-01`, `ADR-0016`, `ADR-0017`
- **Migrazioni:** `0007` (additiva)

## 1. Contesto

Il pannello non ospita caselle. I siti WordPress però devono inviare email (conferme di prenotazione, moduli di contatto). L'amministratore configura un fornitore SMTP; i siti lo usano senza che il cliente debba impostare nulla.

## 2. Decisioni

1. **Un relay Postfix con coda, non un invio diretto dal sito.** `hp_mail_relay` accoda i messaggi (fino a 5 giorni) e li consegna al fornitore: se il fornitore è irraggiungibile il sito non perde nulla e `wp_mail` risponde subito. Immagine `boky/postfix:5.2.1-alpine`. **Il tag può spostarsi** finché lo Step 6 non fissa i digest; l'immagine è scaricata in anticipo su ogni server (`prewarmSiteImages`), così la prima applicazione non aspetta il pull.
2. **Recinto di topologia.** Nessuna porta pubblicata; le porte 25 e 587 sono aperte solo dentro le reti Docker; `mynetworks` copre solo gli intervalli privati. L'host può inviare: è accettato. I siti hanno comunque uscita Internet attraverso la loro rete edge, quindi il relay è la via **predefinita**, non l'unica.
3. **Percorso del segreto.** Riga cifrata (`AES-256-GCM`) → IPC firmato → file `0444` in una directory `0755` sotto `/run/hosting-panel` (`3770 root:hp-ipc`) → bind della **directory**. I membri di `hp-ipc` (`hp-api`, `hp-agent`) possono leggere il file: è accettato, perché `hp-api` possiede già la password e `hp-agent` è un demone fidato del pannello. Perché una directory e non un bind `*_FILE`: un bind di singolo file fissa l'inode e il relay non vedrebbe un file riscritto. Per lo stesso motivo i file di posta dei siti sono scritti **sul posto** (mai per rename) e portati esplicitamente a `0644` con `chmod`, perché l'executor gira con `UMask=0007`. La password non compare mai in env, argv, etichette, hash di configurazione, DTO, audit, outbox, errori IPC o log; vive in chiaro solo nella memoria dell'API durante l'applicazione, nel corpo IPC firmato e nel file tmpfs.
4. **`CP-01`.** Con il pannello fermo il relay e i siti continuano a girare (`RestartPolicy unless-stopped`; il relay è ricreato solo se cambia l'etichetta dell'hash di configurazione). Eccezione: dopo un **riavvio dell'host con il control plane giù**, la password (solo in tmpfs) non c'è: i messaggi sono accodati ma non consegnati finché l'API non torna e la riapplica. L'executor allora riavvia il relay e lancia `postqueue -f` per svuotare la coda. È l'**unica exec**, con argv fisso `["postqueue", "-f"]`; è eseguita solo se il contenuto di `sasl_passwd` cambia. I siti continuano a servire.
5. **Riscrittura del mittente.** Busta **e** intestazione: serve `local_header_rewrite_clients`. Il mittente è `noreply@<dominio mittente>` con il nome del sito; `Reply-To` è mantenuto quando il sito imposta un mittente reale. La busta è riscritta da `sender_canonical_classes=envelope_sender` con `static:` (`Return-Path` = `noreply@`); `From:` e `Sender:` da un `header_checks` `regexp:` in linea con `REPLACE`, perché `header_sender` riscriverebbe anche `Reply-To` (collaudo Step 2c, O1). `From:` conserva il nome visualizzato (anche ripiegato o tra virgolette con `,` e `<`) solo se fuori dalle virgolette non contiene `@ , ; :`; altrimenti diventa il solo indirizzo, così un secondo indirizzo non può nascondersi nel nome. `Sender:` diventa `noreply@`. Le regole valgono per tutta la posta del relay: vi passano solo i siti.
6. **TLS verificato.** `smtp_tls_security_level=secure` (con wrapper mode sulla 465) contro il bundle CA dell'immagine; la password non viaggia mai in chiaro né verso un server non autenticato. Per questo l'host del fornitore deve essere un **nome**, non un IP. Porte ammesse: 25, 465, 587, 2525.
7. **Limiti fissi.** 200 messaggi e 1000 destinatari all'ora per container mittente (`smtpd_client_recipient_rate_limit`: senza, un sito compromesso arriverebbe a 20 000 destinatari/ora sull'account condiviso del fornitore), 100 destinatari per messaggio, 25 MiB. `smtpd_client_event_limit_exceptions` non deve essere vuoto: vuoto, Postfix ripristina il predefinito che esenta anche gli indirizzi dei siti. Contiene solo `127.0.0.0/8`.
8. **Il must-use plugin è un predefinito** a `PHP_INT_MIN`: il plugin SMTP del sito, se presente, ha la precedenza. Tre bind di sola lettura per container (`siteMailBinds`) sotto `/var/lib/hosting-panel/site-mail`; il rilevamento di modifiche fuori banda accetta esattamente quei tre e nessun altro bind host.
9. **Redeploy una tantum alla 0.5.0.** I siti precedenti sono ridistribuiti automaticamente una volta, con una nuova revisione che porta `siteMail` (coerente con l'hash), saltando i siti con servizio fermo (aggiornati dopo il riavvio). Il reconciler di deriva, di sola osservazione, non poteva farlo. Ogni sito in esecuzione si riavvia una volta (pochi secondi).
10. **L'API non nomina mai immagine, mount, rete, chiave Postfix o comando.** Invia `siteMail: boolean` e `MailRelayApplyRequest | null`; validazione dei campi a entrambi i capi (schema dei contratti nell'API, schema IPC nell'executor).
11. **Set di capability.** `CapDrop: ["ALL"]` più `CHOWN`, `DAC_OVERRIDE`, `SETGID`, `SETUID`, ridotto nel collaudo dello Step 2c (Task 9): senza `SETUID`, `SETGID` o `DAC_OVERRIDE` Postfix non parte; `CHOWN` serve allo script d'avvio dell'immagine per riassegnare lo spool (senza, avvisa «installation might be broken»); `FOWNER` e `NET_BIND_SERVICE` non servono (Docker imposta `ip_unprivileged_port_start=0`); `no-new-privileges`, `PidsLimit 128`, memoria limitata.
12. **Decisioni del proprietario.** Mittente `noreply@<dominio mittente>` con nome del sito e `Reply-To`; gli errori di invio sono visibili solo all'amministratore; le email di reimpostazione password del pannello sono rimandate allo Step 6; nessun SPF/DKIM per sito (il cliente vede «nulla da configurare», la pagina admin suggerisce SPF/DKIM per l'unico dominio mittente); il test di invio che scade restituisce `OPERATION_AMBIGUOUS` («potrebbe essere stato inviato»). Lo stesso vale quando la risposta dell'executor al test non si riesce a leggere (corpo non JSON o fuori schema, `5xx` senza la busta d'errore): l'email è inviata una sola volta e l'audit registra un esito sconosciuto (issue #182). `smtp_connect_timeout=15s`, sotto l'attesa di 20 s del test: una porta del fornitore bloccata in silenzio risponde «irraggiungibile» e non «ancora in invio» (collaudo Step 2c, O2).

## 3. Limiti noti

- Gli errori sono letti dalle ultime 5000 righe di log del relay.
- Nessuna attribuzione per sito e nessun relay per sito.
- Il volume della coda (`hp_mail_relay_spool`) non è mai ripulito.
- Docker crea `wp-content/mu-plugins` e un punto di mount vuoto `hp-mail.php` nel volume del sito, di proprietà di root: compariranno nei backup dello Step 3 e nelle importazioni dello Step 4.
- Una newsletter richiede un servizio esterno: il limite di 200/ora non la regge.

## 4. Le applicazioni non usano il relay (decisione del proprietario, issue #176)

Il relay serve i siti WordPress gestiti e nessun altro. Un'applicazione degli stack (`ADR-0035`), anche quella creata dal modello WordPress predefinito, **non usa il relay del pannello, per ora**: non porta il must-use plugin `siteMail`, non riceve i bind di `siteMailBinds` e non ha una rete o un nome del relay. Il prodotto del sito gestito non cambia: ha il suo percorso (decisioni 1-12) e resta com'è.

Perché:

- **Nessun percorso di rete.** Il relay vive sulla rete `hp_mail_net`, una rete della piattaforma che i siti gestiti frequentano. Un container di stack non entra mai in una rete della piattaforma (`ADR-0035` §2.7): ha solo la rete privata e, se ha un ingresso, quella edge del suo stack (o, per un database, anche la rete privata di un'altra applicazione dello stesso cliente, `ADR-0039`), quindi non raggiunge il relay. Collegare il relay alla rete di ogni stack, o aprire le porte 25 e 587 fuori dal recinto della decisione 2, allargherebbe il confine che `ADR-0035` ha chiuso.
- **Nessun segreto del relay in un piano.** La password del fornitore passa dall'IPC firmato a un file in `/run/hosting-panel` (decisione 3). Il piano di uno stack contiene immagini, comandi, ambiente e volumi del cliente e non deve mai portarla: né in una variabile, né in un file letto dal container.
- **Nessuna regola per un'applicazione.** I limiti della decisione 7 (200 messaggi e 1000 destinatari all'ora) valgono per «container mittente» di un sito, il mittente della decisione 5 è `noreply@<dominio mittente>` con il nome del sito, e il limite noto «nessuna attribuzione per sito» vale anche qui. Per un'applicazione non c'è un mittente, un volume né un responsabile scritti: lasciarla usare il relay darebbe a un'immagine scelta dal cliente l'account condiviso del fornitore.

Conseguenza per il cliente: l'applicazione WordPress del modello predefinito non invia email da sola. Per la password dimenticata, i nuovi utenti e gli avvisi dei moduli serve un plugin di posta collegato al suo account email; la descrizione del modello e la pagina dell'applicazione lo dicono prima e dopo l'installazione. Nessuna immagine, variabile d'ambiente o rete di un'applicazione cambia per questa decisione.

Cosa deve stabilire un progetto futuro, prima di aprire il relay alle applicazioni:

1. **Chi può inviare**: tutte le applicazioni, solo alcuni modelli o solo chi lo chiede, e con quale consenso del cliente.
2. **Con quale mittente**: un dominio mittente per applicazione, e come si evitano mittenti falsi fra clienti.
3. **Quanto**: un limite per applicazione (non per container) e un'attribuzione per applicazione nel relay e nell'audit.
4. **Come l'applicazione raggiunge il relay senza una rete della piattaforma**: un ingresso dedicato alle applicazioni, con le sue credenziali per applicazione, senza il segreto del fornitore e senza una rotta verso le altre reti.
