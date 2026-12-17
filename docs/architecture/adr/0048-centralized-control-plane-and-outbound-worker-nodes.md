# ADR 0048 — Control Plane Centrale Ridondabile e Worker Node Sottili con Canale Outbound

- **Stato:** `APPROVATO — architettura target`
- **Data:** 2026-12-17
- **Riferimento:** `GLOSSARY.md`, `ADR-0003` (evolve la baseline single-VPS), `ADR-0008` (superato per la gestione multi-nodo), `ADR-0013` (autenticazione IPC `Ed25519`), issue #554 (`DOCS-09`)

Per gestire più **Node** distribuiti con multi-tenancy, scheduling e failover automatico da un unico pannello, il sistema evolve verso un **Control Plane** centrale stateless e ridondabile che orchestra **Node** sottili tramite canale outbound cifrato, mantenendo la modalità All-in-One (`ADR-0003`) come caso particolare a 1 singolo **Node** e preservando l'invariante `CP-01`.

---

## 1. Contesto e Decisione

La baseline `ADR-0003` impone l'installazione completa di UI, API e PostgreSQL locale su ogni VPS, mentre `ADR-0008` ipotizzava un Hub federato sopra Control Plane autonomi. Questo modello non abilita scheduling multi-nodo, scaling orizzontale né failover automatico centralizzato tra macchine e provider diversi.

Decisioni adottate:

1. **Control Plane Centrale + Worker Node sottili (All-in-One = 1 Node):**
   Un unico **Control Plane** (`apps/api` + `apps/web` + PostgreSQL) detiene lo stato desiderato dell'intera piattaforma e gestisce N **Node** remoti che eseguono esclusivamente i daemon di data-plane (`apps/docker-executor`, `apps/host-agent` e ingress locale ove previsto dal ruolo). Un'installazione singola su una VPS resta pienamente supportata come **Cluster** a 1 **Node** che ricopre localmente tutti i ruoli (`control-plane`, `edge`, `worker`, `data`).
2. **Alta Disponibilità del Control Plane:**
   Un sistema che offre alta SLA non può avere il motore di failover come Single Point of Failure. `apps/api` e `apps/web` sono progettati per girare in modalità stateless su ≥2 **Node** davanti a un **PostgreSQL HA**, spostando stato in-memory (rate-limit, lock) su storage condiviso e usando leader election per i loop periodici (reconcile, failover, backup scheduler, renewal TLS). L'invariante `CP-01` resta vincolante: i **Workload** in esecuzione continuano a servire traffico anche se il Control Plane è temporaneamente irraggiungibile.
3. **Enrollment e Connettività Outbound Cifrata:**
   I **Node** remoti non espongono mai porte Docker o di controllo su Internet pubblico. Ogni **Node** esegue enrollment con token monouso, riceve identità crittografica **mTLS / Ed25519** (estendendo `packages/contracts/src/ipc-auth.ts`) e apre una connessione **outbound** cifrata (tunnel WireGuard / sessione autenticata verso il Control Plane), garantendo operatività trasparente anche per macchine in datacenter privati dietro NAT o firewall restrittivi.
4. **Gerarchia Commerciale a 2 Livelli:**
   Il modello di dominio resta a due livelli: **Platform Operator → Tenant** (con RBAC multi-utente interno al **Tenant**), escludendo un terzo livello gerarchico Reseller/White-Label nativo.
5. **Evoluzione Incrementale sul Monorepo Esistente:**
   L'architettura è implementata in modo incrementale e retrocompatibile sull'attuale monorepo tramite migrazioni SQL additive (es. aggiunta di routing `host_id` su `outbox_events` e `operations`, trasformazione dell'host locale esistente nel primo **Node** del **Cluster**).

---

## 2. Opzioni Considerate

- **Hub Federato sopra Control Plane locali autonomi (`ADR-0008`):** preserva l'autonomia del singolo VPS ma rende estremamente complessi scheduling cross-node, consistenza delle quote di **Tenant** su più macchine e failover automatico dei **Workload**. Scartata.
- **Control Plane Centrale a istanza singola senza HA:** più semplice da operare inizialmente, ma sospende failover automatico, gestione DNS e rinnovo TLS proprio in caso di guasto del nodo di controllo. Scartata.
- **Modello Solo-SaaS eliminando la modalità All-in-One:** costringerebbe a mantenere due basi architetturali o penalizzerebbe deployment piccoli/dev. Scartata.
- **Gerarchia a 3 livelli con Reseller nativo:** impatterebbe ogni foreign key, policy ABAC, quota e UI prima che vi sia un requisito core verificato. Scartata.

---

## 3. Conseguenze

- `ADR-0008` è formalmente superato per la strategia multi-nodo; il concetto di *fencing* viene generalizzato nella **Fencing Epoch** (`ADR-0050`).
- Il dispatch singleton su Unix Domain Socket in `apps/api/src/create-app.ts` dovrà evolvere in un router per-`node_id` che supporta sia il trasporto UDS locale (All-in-One) sia il trasporto remoto cifrato verso i **Node** registrati.
- Tutti i meccanismi in-memory di `apps/api` (es. lockout/rate-limit in `login.service.ts` e loop schedulati in `create-app.ts`) dovranno diventare multi-istanza safe prima di abilitare il Control Plane HA.
