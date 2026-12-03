# ADR 0044 — Le Reti di Siti e Applicazioni Prendono un Piccolo Blocco da un Intervallo del Pannello

- **Stato:** `PROPOSTO` — le scelte di fondo sono del proprietario (solo le quattro reti di siti e applicazioni, intervallo `172.16.0.0/16`, nessuna variabile d'ambiente, `default-address-pools` solo come consiglio); le misure dei blocchi e il resto, N3–N8, sono dell'agente; in attesa di approvazione
- **Data:** 2026-12-03
- **Riferimento:** `ADR-0035` (applicazioni: una rete privata e una edge per applicazione); issue #99 (FEAT-28)
- **Migrazioni:** nessuna

Questo ADR fa scegliere all'esecutore Docker un piccolo blocco di indirizzi per ogni rete di un sito e di un'applicazione, da un intervallo che è del pannello, invece di lasciare che Docker ne dia uno largo. Così un server regge centinaia di siti e applicazioni senza cambiare le impostazioni del demone Docker, e quando lo spazio finisce lo dice con parole proprie.

---

## 1. Contesto

Ogni rete creata senza un indirizzo prende un blocco dai **gruppi di indirizzi predefiniti di Docker**: da `172.17.0.0/16` a `172.31.0.0/16` (un blocco `/16` ciascuno) e poi `192.168.0.0/16` a pezzi di `/20`. In un'installazione predefinita sono circa 31 reti. Ne servono due per ogni sito (`hp_site_<id>_net` e, se è esposto in HTTP, `hp_edge_<id>_net`), due per ogni applicazione (`hp_appnet_<stackId>` e, se ha un indirizzo web, `hp_appedge_<stackId>`) e sei sono della piattaforma: il server si ferma intorno a una dozzina fra siti e applicazioni.

Quando i blocchi finiscono, Docker rifiuta la rete e l'esecutore lo riferisce come «impossibile creare la rete», con il codice `DOCKER_ENGINE_UNAVAILABLE`. Il cliente legge «riprova fra qualche minuto», e l'amministratore non sa che il server è pieno. Riprovare non serve: finché nessuno fa spazio, il rifiuto è lo stesso.

## 2. Decisioni

### N1 — Quali reti

Solo le quattro reti **per sito e per applicazione**: `hp_site_<id>_net`, `hp_edge_<id>_net`, `hp_appnet_<stackId>`, `hp_appedge_<stackId>`. Ogni altra rete (sei della piattaforma, prima di tutte `hp_ingress_net`) resta sui gruppi di Docker, come oggi. Una rete che esiste già **tiene il blocco che ha**: nulla viene ricreato, e chi controlla se una rete è del pannello continua a non guardare gli indirizzi.

### N2 — L'intervallo

`172.16.0.0/16`, una **costante dell'esecutore** (`apps/docker-executor/src/network-subnets.ts`): niente variabile d'ambiente, niente impostazione, nessun modo di cambiarlo senza un rilascio.

- I gruppi predefiniti di Docker saltano `172.16.0.0/16`: non c'è un conflitto con le reti che Docker sceglie da solo.
- Sta dentro `172.16.0.0/12`, che la regola del firewall e i `mynetworks` del relay di posta già considerano interno: nessuna fiducia nuova.

### N3 — La misura dei blocchi

- **`/28`** (13 indirizzi usabili) per `hp_site_<id>_net`, `hp_edge_<id>_net` e `hp_appedge_<stackId>`: ci stanno pochi contenitori e, sulla rete edge, il proxy.
- **`/27`** (29 indirizzi usabili) per `hp_appnet_<stackId>`. Una rete privata ospita **tutti i componenti** dell'applicazione e **le basi di dati collegate**. Il formato dei modelli ammette al massimo 8 servizi e 4 basi di dati collegate per applicazione (`APP_TEMPLATE_LIMITS.services` e `MAX_APP_STACK_LINKS_PER_APPLICATION`): 12 contenitori più il gateway, che in un `/28` (13 indirizzi) non entrano con margine. Il `/27` è la misura più piccola che li contiene tutti.

### N4 — Come si sceglie il blocco

L'esecutore legge le reti (`GET /networks`) e le rotte dell'host (vedi sotto), raccoglie i blocchi che hanno già un indirizzo dentro `172.16.0.0/16` e prende il **primo blocco allineato** della misura giusta che nessuno di quelli tocca. Crea la rete con quel blocco.

**Docker non rifiuta un blocco che si sovrappone a una rotta dell'host.** Controlla un indirizzo richiesto con `--subnet` solo contro le **proprie** reti; evita le rotte dell'host (una VPN, una LAN) soltanto quando sceglie lui il gruppo. Per questo il blocco che l'esecutore chiede va controllato dall'esecutore stesso: se una rotta dell'host sta dentro `172.16.0.0/16`, un blocco che la copre sarebbe accettato da Docker e porterebbe via gli indirizzi alla VPN o alla LAN.

**Le rotte dell'host.** Prima di scegliere, l'esecutore legge `/proc/net/route` (una lettura di file: nessun programma, nessun montaggio nuovo; l'esecutore gira sull'host e vede la sua tabella). La funzione che la legge è pura e ha le sue prove (`apps/docker-executor/src/host-routes.ts`): destinazione e maschera sono parole esadecimali di 8 cifre in ordine little-endian (`192.168.0.0/16` è `0000A8C0` con maschera `0000FFFF`), la prima riga (`Iface`) e le righe vuote non sono rotte.

- Ogni blocco che si sovrappone a una rotta con prefisso maggiore di 0 è saltato.
- **La rotta predefinita** (prefisso 0) è ignorata: copre tutto, e renderebbe pieno l'intervallo sempre.
- **Una rotta uguale alla sottorete di una rete di Docker** (stessa destinazione e stessa maschera) non è una rotta dell'host: Docker l'ha creata per quella rete, che l'elenco delle reti già mostra. Non cambia il blocco scelto, perché l'elenco ha già quello stesso blocco.
- **Se il file non si legge, o una riga non è una rotta**, l'esecutore fa come prima per quel file o per quella riga (solo l'elenco delle reti conta), e lo scrive **una volta** nel suo registro (`host_routes_unreadable`, `host_routes_malformed` con il numero delle righe), **senza il percorso né la riga**. La lettura non ferma mai un'operazione.

Se Docker risponde che l'indirizzo si sovrappone a una sua rete (un'altra rete creata nello stesso istante: l'elenco era già vecchio), l'esecutore passa al blocco dopo, fino a **8 tentativi**. Ogni altra risposta, il `201` e il `409` compresi, torna a chi ha chiamato com'era.

### N5 — Quando lo spazio finisce

Se nessun blocco è libero, o Docker ne rifiuta otto di fila, l'operazione è rifiutata con un motivo proprio, **mai** `DOCKER_ENGINE_UNAVAILABLE`:

- **Applicazioni:** il motivo `STACK_NETWORK_RANGE_FULL`, con il codice `HOST_POLICY_DENIED` (come gli altri rifiuti del server che il cliente non può risolvere). Il cliente legge che il server non ha più spazio e che deve contattare l'amministratore del server; non c'è «riprova».
- **Siti:** lo stesso motivo e lo stesso codice, nel modo in cui un sito già porta il suo guasto alla pagina (il codice dell'operazione e il suo messaggio pubblico). Nessun canale nuovo.

Se l'elenco delle reti non si legge, resta `DOCKER_ENGINE_UNAVAILABLE`: quello è un guasto del motore, non un intervallo pieno.

### N6 — La risposta di Docker non è verificata

Il testo con cui un Docker reale rifiuta un blocco che si sovrappone, e quello di un gruppo esaurito, **non sono stati verificati** (nessuna prova su un Docker reale, §6). L'esecutore riconosce la sovrapposizione con il segnale più stretto che l'adattatore già usa: uno stato `4xx` (non `404`, non `409`) il cui messaggio contiene «overlap». Il demone finto dei test dà la stessa risposta.

### N7 — Le prove su Docker reale

I giudici delle prove di accettazione (`infra/linux/accept-app-*.mjs`) che rifiutavano ogni indirizzo (`IPAM`) accettano ora, **sulle sole quattro reti**, un solo blocco `/27` o `/28` allineato dentro `172.16.0.0/16` e nient'altro (né un gateway, né un altro intervallo); ogni altra rete resta senza indirizzo. Le prove che hanno reti di prova proprie (`10.240–254`, `/24`) non cambiano.

### N8 — Il consiglio, non il comportamento: `default-address-pools`

Un amministratore che vuole più spazio, o che non vuole che la sua VPN o la sua LAN dentro `172.16.0.0/16` tolga blocchi al pannello (le rotte dell'host sono saltate, N4, ma lo spazio che coprono non serve più), può allargare i gruppi di Docker con `default-address-pools` in `/etc/docker/daemon.json`. Richiede il riavvio di Docker, e quindi di tutti i contenitori: è una scelta dell'amministratore e il pannello **non la tocca** né la consiglia in automatico. L'intervallo del pannello resta quello, e per cambiarlo serve un rilascio.

### Alternative scartate

- **(a) Allargare i gruppi di Docker con `default-address-pools`.** Funziona, ma chiede un riavvio del demone (tutti i contenitori si fermano) e una modifica del server che l'installatore non fa oggi; resta come consiglio (N8).
- **Un intervallo scelto da una variabile d'ambiente.** Un'impostazione in più da proteggere e da documentare, per un caso (rete dell'amministratore dentro `172.16.0.0/16`) che si risolve già con N8; il proprietario ha escluso una variabile nuova.
- **Un blocco `/24` come Docker fa con `docker network create --subnet`.** Un `/16` contiene 256 blocchi `/24`: 128 fra siti e applicazioni con due reti ciascuno, appena sopra il minimo di cento dell'issue, contro i 2048 che danno i `/28`.
- **Un solo `/28` per ogni rete, anche la privata di un'applicazione.** 13 indirizzi non bastano a 12 contenitori più il gateway (N3).
- **Lasciare che sia Docker a rifiutare un blocco sulle rotte dell'host.** Era la scelta della prima versione di questo ADR, e **era sbagliata**: Docker controlla un indirizzo richiesto solo contro le proprie reti, quindi accetta un blocco che copre una VPN o una LAN. Oggi l'esecutore legge `/proc/net/route` (N4): una lettura di file, senza montaggi né programmi.
- **Ricreare le reti già esistenti.** Fermerebbe siti e applicazioni in funzione senza motivo.

## 3. Conseguenze

- **Capacità.** Un `/16` contiene 4096 blocchi `/28`. Un sito ne prende 2; un'applicazione ne prende 3 (un `/27`, che vale due blocchi, e un `/28`). Sono **fino a 2048 siti**, meno se si mescolano applicazioni: circa 1365 applicazioni.
- **Un limite noto.** Una VPN, una LAN o una rete dell'host dentro `172.16.0.0/16` toglie i suoi blocchi al pannello (N4): se è larga, l'intervallo può sembrare pieno, e un `172.16.0.0/12` come rotta lo rende pieno. Una rotta più corta di `/8` non conta: è la rotta predefinita divisa in due da una VPN che prende tutto il traffico (`0.0.0.0/1` e `128.0.0.0/1`), e la rotta che Docker aggiunge per la sua rete, più specifica, vince su di essa come sulla predefinita (`HOST_ROUTE_MIN_PREFIX` in `apps/docker-executor/src/host-routes.ts`). Il blocco non va mai sopra la rotta, ma lo spazio perso non si recupera. Se la tabella delle rotte non si legge, l'esecutore torna a guardare solo le reti di Docker, e il blocco scelto può coprire una rotta dell'host. L'intervallo è una costante dell'esecutore: chi ha la propria rete in quell'intervallo non può spostare quello del pannello senza un rilascio (consiglio: N8).
- **L'ordine nella ricreazione di un sito.** La rete edge di un sito che si raggiunge per la prima volta da HTTP si crea ora **prima** di toccare il contenitore che gira, insieme alla rete del sito: se l'intervallo è pieno, il rifiuto arriva con il contenitore vecchio ancora in funzione, e non dopo la sua rimozione.
- **Le reti già esistenti restano come sono**, con un blocco `/16` o `/20` di Docker: continuano a consumare i gruppi di Docker. Lo spazio dei gruppi non si libera, ma non serve più alle reti nuove.
- **Il rifiuto di un intervallo pieno compare in due punti** (applicazioni e siti) con la stessa frase per il cliente e per l'amministratore: «il server non ha più spazio per un'altra applicazione o un altro sito».
- **Nessuna migrazione, nessuna rotta nuova.** L'elenco dei motivi dei rifiuti delle applicazioni cresce di uno (`STACK_NETWORK_RANGE_FULL`): il contratto OpenAPI lo nomina.

## 4. Come è stato costruito

- **Intervallo e scelta del blocco** (`apps/docker-executor/src/network-subnets.ts`): `createNetworkInRange(request, corpo, prefisso, rotte)` legge le reti e le rotte dell'host, prende il primo blocco allineato libero, crea la rete, e su una risposta di sovrapposizione (una gara persa) prova il blocco dopo, fino a `NETWORK_RANGE_ATTEMPTS` (8). Le rotte le dà `apps/docker-executor/src/host-routes.ts` (`parseProcNetRoute`, `createHostRouteReader`): `AppStackEngineDeps.hostRoutes` e l'opzione `hostRoutes` dell'adattatore sono solo per le prove. Le costanti: `PLATFORM_NETWORK_RANGE`, `SMALL_NETWORK_PREFIX` (28), `APP_INTERNAL_NETWORK_PREFIX` (27). Un blocco di IPv6 o un indirizzo non leggibile nell'elenco non ne blocca nessuno.
- **Applicazioni** (`apps/docker-executor/src/app-stacks/engine.ts`): `ensureNetwork` passa per `createNetworkInRange`, con `/27` per la rete privata e `/28` per la edge.
- **Siti** (`apps/docker-executor/src/docker-engine-adapter.ts`): `ensureNetwork` ha un'opzione `rangePrefix`, che le due chiamate di `hp_site_*` e `hp_edge_*` valorizzano. Le reti della piattaforma non la passano e restano come prima.
- **Il motivo nuovo**: `STACK_NETWORK_RANGE_FULL` in `packages/contracts/src/app-templates/issues.ts` e `stack-ipc.ts` (con il codice `HOST_POLICY_DENIED`), nella tabella dei guasti dell'API (`app-stack-runtime-policy.ts`), nell'aiuto che legge il guasto di un sito (`apps/api/src/runtime/network-range.ts`, usato dal provisioner dei siti e dal worker dell'outbox), nei testi per il cliente e per l'amministratore (`apps/web/src/i18n/it.ts` e `en.ts`) e in `docs/api/openapi.yaml`.
- **Il testo del ripristino**: `apps/api/src/backups/site-restore-applier.ts` dice sull'operazione e sui suoi passi che il server non ha più spazio (`networkRangeFullFailure`), come il provisioner dei siti, invece di «il sito non si è avviato».
- **Prove di accettazione**: otto giudici (`accept-app-stack-backups`, `-databases`, `-engine`, `-http-cache`, `-wordpress`, `-worker-storage`, `accept-app-tasks`, `accept-app-terminal`) mostrano le **altre** reti nell'elenco `GET /networks` con i soli blocchi di indirizzi (`IPAM.Config`: nessun nome, nessuna etichetta, nessun identificativo), così il blocco scelto evita quelli del pannello già installato; le reti della prova restano intere. Gli stessi giudici dove l'`IPAM` è ammesso (databases, http-cache, wordpress, worker-storage, tasks, terminal) accettano solo l'indirizzo di N7, con casi negativi per un indirizzo mancante, di un altro intervallo, troppo largo, non allineato, con un gateway, con un `Driver` dell'`IPAM`; le prove che guardano la forma della rete controllano il `/27` e il `/28`.
- **Documentazione**: questo ADR, il README e la procedura 1 e il motivo `STACK_NETWORK_RANGE_FULL` di `docs/runbooks/application-stacks.md`.

## 5. Che cosa è provato

- `apps/docker-executor/test/network-subnets.test.ts`: il primo blocco libero, la misura `/28` e `/27`, i blocchi già presi saltati, di qualunque misura (anche quelli più larghi che li contengono), e le reti fuori dall'intervallo ignorate, il passaggio al blocco dopo su una sovrapposizione, il limite di 8 tentativi, le rotte dell'host saltate (anche una rotta `/12` che copre tutto: intervallo pieno, senza una rete creata), la rotta predefinita ignorata, la rotta uguale a una rete di Docker, un elenco con le sole sottoreti, il motivo `STACK_NETWORK_RANGE_FULL` quando l'intervallo è pieno, `DOCKER_ENGINE_UNAVAILABLE` quando l'elenco non si legge, il `409` e il `201` che tornano com'erano.
- `apps/docker-executor/test/host-routes.test.ts`: la lettura di `/proc/net/route` (destinazione e maschera esadecimali little-endian, ogni prefisso da `/1` a `/32`, la prima riga, le righe sbagliate), la lettura che fallisce o che trova righe sbagliate (nessuna rotta, un solo messaggio nel registro, senza il percorso né la riga) e il registro che si rompe.
- `apps/docker-executor/test/app-stack-engine.test.ts` e `apps/docker-executor/test/site-network-subnets.test.ts`: le quattro reti hanno un blocco giusto dentro l'intervallo, le reti della piattaforma no, una rete che esiste non è toccata, i blocchi sulle rotte dell'host sono saltati, e un sito che si raggiunge da HTTP con l'intervallo pieno lascia il contenitore vecchio in funzione.
- `packages/contracts/test/*`, `apps/api/test/app-stack-runtime-policy.test.ts`, `apps/api/test/app-stack-runtime.unit.test.ts`, `apps/api/test/network-range.test.ts` e `apps/api/test/managed-sites.integration.test.ts`: il motivo nuovo ha il suo codice e la sua frase, e un sito il cui intervallo è pieno finisce con quel codice e quel messaggio pubblico. `apps/api/test/admin-restore.integration.test.ts`: lo stesso per un ripristino il cui avvio trova l'intervallo pieno.
- `apps/web/test/app-stacks-text.test.ts`: il cliente legge che il server non ha più spazio e chi contattare, in italiano e in inglese.
- Controllo dei tipi e lint dei pacchetti toccati; il controllo completo è quello della CI sulla PR.

## 6. Non provato

- **Un Docker reale.** La risposta di sovrapposizione e quella di un gruppo esaurito sono quelle che il demone finto dà, non quelle di un Docker vero (N6). I giudici delle prove di accettazione sono cambiati (anche l'elenco delle altre reti, solo con i blocchi) e **non sono stati eseguiti**: li esegue chi ha un Docker.
- **Un server con molte reti.** Nessuno ha creato centinaia di siti e applicazioni: la capacità di §3 è un calcolo.
- **Una rotta dell'host dentro l'intervallo.** La lettura di `/proc/net/route` è provata con tabelle scritte a mano, nel formato che il kernel stampa, e il blocco saltato contro il demone finto: nessuno l'ha provata contro una VPN vera, né ha verificato che il formato sia lo stesso su un kernel diverso.

## 7. Punti aperti

- **Le decisioni N3–N8 sono dell'agente**, nei limiti scelti dal proprietario; nessuno le ha approvate una per una.
- **La pagina di salute dell'amministratore non dice quanti blocchi restano.** L'issue #99 lo propone; qui il server dice solo, al momento del rifiuto, che lo spazio è finito. Un contatore sarebbe una lettura in più delle reti, e non è in questo lavoro.
- **Lo spazio delle reti rimaste dopo la cancellazione** non è controllato: una rete di un sito o di un'applicazione cancellati e rimasta indietro tiene il suo blocco finché qualcuno non la toglie (procedura 1 del runbook delle applicazioni).
