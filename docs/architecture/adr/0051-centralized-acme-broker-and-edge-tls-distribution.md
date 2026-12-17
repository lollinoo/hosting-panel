# ADR 0051 — ACME Broker Centralizzato nel Control Plane e Distribuzione TLS verso gli Edge Node

- **Stato:** `APPROVATO — architettura target`
- **Data:** 2026-12-17
- **Riferimento:** `GLOSSARY.md`, `ADR-0014`, `ADR-0017` (evoluto per multi-Edge), `ADR-0030`, `ADR-0031`, `ADR-0050`, issue #554 (`DOCS-09`)

Nei **Cluster** con più **Edge Node**, l'emissione e il rinnovo dei certificati ACME sono centralizzati nel **Control Plane** (ACME Broker), che persiste certificati e chiavi cifrate in PostgreSQL e li distribuisce in modo atomico e read-only a tutti gli **Edge Node**, eliminando i file locali `acme.json` di Traefik.

---

## 1. Contesto e Decisione

Oggi Traefik gestisce ACME localmente salvando lo stato su disco in `/var/lib/hosting-panel/ingress/acme/acme.json` (`ADR-0017`), mentre i certificati manuali sono già memorizzati cifrati in PostgreSQL (`tls_certificates` / `tls_certificate_versions`) e pubblicati atomicamente in sola lettura con un contatore single-server (`tls_publish_state`, `ADR-0031`).

Con ≥2 **Edge Node** distribuiti su provider diversi (e traffico bilanciato Multi-A, `ADR-0050`), lasciare a ciascun Traefik un `acme.json` autonomo causa fallimenti sistematici delle challenge HTTP-01 (la verifica Let's Encrypt può atterrare su un Edge diverso da quello che ha avviato la richiesta) e consumo moltiplicato dei rate-limit della CA.

Si decide di adottare il **Control Plane come ACME Broker centralizzato**:

1. **Emissione e Rinnovo Unico:** il **Control Plane** (con leader election) esegue le challenge ACME — **HTTP-01** instradando tutte le richieste `/.well-known/acme-challenge/` da qualsiasi **Edge Node** verso il Control Plane tramite mesh WireGuard, oppure **DNS-01** tramite il DNS gestito o provider API configurato.
2. **Unica Sorgente di Verità in PostgreSQL:** i certificati ACME e manuali condividono il modello cifrato già introdotto da `ADR-0031` (`tls_certificates` / `tls_certificate_versions`, chiavi cifrate AES-256-GCM con AAD legato al `tenant_id`).
3. **Distribuzione Push/Sync Atomica agli Edge Node:** il Control Plane pubblica i certificati su tutti gli **Edge Node** del **Cluster** come file statici read-only (stesso pattern atomico di `ADR-0031`), tracciando lo stato di pubblicazione **per singolo Edge Node** invece del contatore singleton attuale.

---

## 2. Opzioni Considerate

- **ACME locale su ciascun Edge Node (`acme.json`):** incompatibile con ingress Multi-A distribuito e soggetto a rate-limit e certificati divergenti tra Edge. Scartata.
- **Storage KV distribuito dedicato al layer Edge (es. etcd/Consul o Traefik Enterprise):** introduce un ulteriore sistema distribuito stateful (o licenze commerciali) duplicando la persistenza sicura già esistente in PostgreSQL. Scartata.

---

## 3. Conseguenze

- Gli **Edge Node** diventano completamente stateless rispetto ai certificati TLS: sostituire o aggiungere un Edge su un nuovo provider richiede solo la sincronizzazione iniziale dal Control Plane.
- `tls_publish_state` evolve da singleton server-wide a stato indicizzato per `node_id` (con verifica di convergenza su tutti gli Edge del Cluster).
- La modalità All-in-One a 1 singolo **Node** può convergere sullo stesso broker centralizzato, riducendo nel tempo i percorsi speciali per la convivenza `acme.json` / certificati manuali di `ADR-0031`.
