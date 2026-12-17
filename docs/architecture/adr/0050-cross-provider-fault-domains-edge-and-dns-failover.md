# ADR 0050 — Fault Domain Multi-Provider, Layer Edge Ridondato, Failover IP/DNS a Due Livelli e Fencing

- **Stato:** `APPROVATO — architettura target`
- **Data:** 2026-12-17
- **Riferimento:** `GLOSSARY.md`, `ADR-0008`, `ADR-0014`, `ADR-0030`, `ADR-0048`, `ADR-0049`, issue #554 (`DOCS-09`)

Su infrastrutture composte da VPS di provider italiani indipendenti (es. ServerEasy, Host.it, datacenter privato) non esistono Load Balancer né Floating IP condivisi tra provider diversi. L'architettura introduce **Fault Domain** espliciti, **Edge Node** ridondati, un contratto trasparente IP/DNS a due livelli e un meccanismo rigoroso di **Fencing Epoch** contro lo split-brain.

---

## 1. Contesto e Decisione

Un dominio puntato a un singolo record `A` statico su un registrar esterno non può essere spostato automaticamente verso l'IP pubblico di un altro provider senza BGP Anycast (non disponibile su VPS standard). Allo stesso tempo, le partizioni di rete parziali tra provider diversi possono causare falsi failover e scritture concorrenti distruttive se un **Node** isolato continua a operare localmente.

Decisioni adottate:

1. **Fault Domain e Confine del Cluster:**
   Ogni **Node** è etichettato con un **Fault Domain** (provider/datacenter fisico). Di default i **Cluster** HA operano entro un singolo **Fault Domain** per mantenere bassa latenza sui servizi stateful; per clienti Ultra-SLA che richiedono continuità anche alla caduta di un intero provider è supportato lo **Stretched Cluster** distribuito su **≥3 Fault Domain dispari** (quorum minimo anti split-brain) su mesh WireGuard, mentre il DR asincrono cross-provider copre il caso standard.
2. **Separazione del Layer Edge (`Edge Node`):**
   Almeno 2 **Edge Node** leggeri (Traefik/HAProxy), collocati su **Fault Domain** diversi, terminano TLS e instradano il traffico via WireGuard verso tutte le **Replica** sane dei Worker. Se cade un Worker Node, gli **Edge Node** lo escludono dal bilanciamento in **`<5 secondi`** senza alcun cambio di IP o DNS.
3. **Contratto IP/DNS a Due Livelli per il Failover degli Edge:**
   - **Livello Full Cross-Provider HA:** il cliente delega la zona DNS al DNS autoritativo ridondato della piattaforma (`ns1`/`ns2` su Fault Domain distinti) oppure usa `CNAME`/`ALIAS` (o DNS provider via API) verso un record gestito dal pannello che espone **Multi-A health-checked** con TTL 30–60s. I client effettuano fallback TCP automatico tra gli IP sani e l'health-checker rimuove l'IP guasto dal DNS in ~15–30s.
   - **Livello Registrar Legacy (singolo record `A` statico):** il cliente punta a un singolo IP (idealmente il Floating IP/VRRP HA di un datacenter privato, se presente). Mantiene il failover `<5s` dei Worker cross-provider dietro l'Edge; la UI esplicita che il failover *dell'Edge tra provider diversi* richiede delega DNS/`ALIAS` (o futuro BGP Anycast).
4. **Rilevazione Guasti con Quorum e Anti-Split-Brain Fencing:**
   Un **Node** transita in stato `offline` solo dopo una finestra di grazia (30–45s) confermata da **≥2 osservatori indipendenti** in **Fault Domain** distinti. Prima di promuovere o riavviare un **Workload** stateful su un altro **Node**, il **Control Plane** esegue il fencing del vecchio **Node** (rimozione dagli **Edge Node**, revoca/rotazione delle credenziali sui **Managed Service** collegati e incremento della **Fencing Epoch**); in parallelo `docker-executor` mantiene un lease per i workload stateful/singleton e applica **self-fencing** (arresto locale del container) se resta isolato dal quorum oltre il TTL del lease.

---

## 2. Opzioni Considerate

- **Proxy Anycast globale obbligatorio (es. Cloudflare for SaaS):** offre failover IP trasparente, ma introduce lock-in su un provider globale extraeuropeo incompatibile con il posizionamento su infrastruttura italiana sovrana. Scartata come dipendenza obbligatoria.
- **Ingresso unico via VRRP nel DC Privato senza DNS gestito:** semplice per i registrar legacy, ma lascia il DC Privato come Single Point of Failure per l'intero parco clienti. Scartata come unico modello.
- **Delega NS obbligatoria per qualsiasi piano HA:** escluderebbe clienti italiani vincolati a registrar statici. Scartata a favore del contratto a due livelli trasparente.
- **Failover ottimistico senza self-fencing lato Worker:** espone i **Workload** `warm-failover` a scritture concorrenti e corruzione dati durante transienti di rete WAN. Scartata.

---

## 3. Conseguenze

- Il pannello estende le integrazioni DNS oltre il solo record `TXT` ACME (`ADR-0030`) per gestire record `A`/`AAAA` health-checked e/o zone autoritative ridondate.
- Il contratto di SLA comunicato al **Tenant** distingue chiaramente la resilienza garantita in modalità DNS delegato/Multi-A rispetto alla modalità singolo IP statico.
- `docker-executor` e il protocollo di heartbeat introducono lease temporizzati e controllo della **Fencing Epoch** prima di mantenere attivi workload singleton/stateful.
