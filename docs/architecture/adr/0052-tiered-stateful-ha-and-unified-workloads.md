# ADR 0052 — Modello Stateful HA a Livelli, Unificazione dei Workload e Backup Cifrati per Tenant

- **Stato:** `APPROVATO — architettura target`
- **Data:** 2026-12-17
- **Riferimento:** `GLOSSARY.md`, `ADR-0016`, `ADR-0022`, `ADR-0035`, `ADR-0036`, `ADR-0038`, `ADR-0039`, `ADR-0050`, issue #554 (`DOCS-09`)

Per offrire alta disponibilità e scalabilità orizzontale reale su reti multi-provider senza ricorrere a filesystem POSIX distribuiti su WAN, l'architettura introduce **HA Tier** espliciti, **Managed Service** stateful HA, un unico modello **Workload** con policy differenziata per Docker Compose custom e chiavi di backup per-**Tenant** su **Backup Target** off-node.

---

## 1. Contesto e Decisione

Nel codice v0.22.0 convivono due famiglie parallele (`sites` WordPress su `hp_mariadb` singolo locale e `app_stacks` su volumi Docker locali), l'import di `docker-compose.yml` è riservato solo all'amministratore e i backup usano una singola chiave locale `/etc/hosting-panel/backup.key`. Questo impedisce sia lo scaling orizzontale di app stateful come WordPress/WooCommerce sia il ripristino automatico cross-provider in caso di perdita totale di una VPS.

Decisioni adottate:

1. **HA Tier Espliciti per ogni Workload:**
   Ogni **Workload** dichiara il proprio **HA Tier**:
   - `single`: 1 **Replica**, nessun failover automatico (piani base / dev).
   - `warm-failover`: 1 **Replica** attiva + standby/ripristino automatico su un altro **Node** in caso di guasto confermato (`ADR-0050`).
   - `active-active`: ≥2 **Replica** concorrenti su **Node** (e opzionalmente **Fault Domain**) distinti dietro **Edge Node** ridondati.
2. **Managed Service Stateful HA (Niente Filesystem POSIX Distribuiti su WAN):**
   - I **Workload** in `active-active` (incluso WordPress/WooCommerce HA) esternalizzano lo stato su **Managed Service** HA gestiti dalla piattaforma: **Database HA** (PostgreSQL + Patroni; MariaDB + Galera o Primary/Replica + ProxySQL, superando il singolo `hp_mariadb` locale), **Object Storage S3-compatibile HA** (es. Garage/MinIO/SeaweedFS o S3 esterno) per media/uploads (`wp-content/uploads`) e **Valkey HA** per sessioni e object cache.
   - Le applicazioni legacy non compatibili con object storage che richiedono strettamente un filesystem POSIX locale utilizzano l'**HA Tier** `warm-failover` (active-passive con replica continua + promozione/restore automatico protetto da **Fencing Epoch**).
3. **Unificazione del Modello Workload e Policy Compose per Pool:**
   - Tutti i nuovi servizi HA (WordPress HA incluso) convergono verso l'unico modello **Workload** (evoluzione di `app_stacks` / `HCP-STACK` con repliche, HA Tier e binding ai **Managed Service**). La famiglia legacy `sites` resta solo per retrocompatibilità single-node fino a migrazione graduale.
   - Sui **Node Pool** `shared`, i **Tenant** installano esclusivamente template dal catalogo approvato dal **Platform Operator**. Sui **Node Pool** `dedicated`, il Platform Operator può abilitare al Tenant l'import guidato di propri `docker-compose.yml`, sempre filtrati dal validatore `compose-import.ts` (vietati `privileged`, `docker.sock`, bind arbitrari sull'host).
4. **Chiavi di Backup per-Tenant e Target Off-Node Cross-Fault-Domain:**
   - La chiave locale `/etc/hosting-panel/backup.key` viene sostituita da chiavi di cifratura restic **per-Tenant** (o per-Workload) custodite cifrate dal **Control Plane** (AES-256-GCM con AAD legato al `tenant_id`), mai confinate al disco di un singolo Worker.
   - Per i **Workload** in `warm-failover` o `active-active` è obbligatorio un **Backup Target** S3-compatibile off-node collocato in un **Fault Domain diverso** dal **Node** primario; il backup su disco locale resta consentito solo per `HA Tier = single`.

---

## 2. Opzioni Considerate

- **Storage POSIX distribuito a blocchi/FS su WAN (CephFS, DRBD/LINSTOR, GlusterFS) per tutti i container:** consentirebbe active-active trasparente per qualsiasi app legacy, ma su VPS di provider italiani diversi introduce latenze di scrittura proibitive, elevata complessità operativa e rischi gravi di corruzione/split-brain. Scartata.
- **Mantenere `sites` e `app_stacks` separati anche nell'architettura HA:** duplicherebbe scheduler, meccanismi di failover, backup e UI. Scartata.
- **Compose arbitrario abilitato anche sui pool `shared`:** viola il modello di isolamento e minaccia definito in `ADR-0012`. Scartata.
- **Chiave di backup unica di Cluster condivisa tra tutti i Tenant:** viola l'isolamento crittografico in caso di compromissione di un singolo Worker Node. Scartata.

---

## 3. Conseguenze

- La piattaforma separa nettamente il piano applicativo scalabile orizzontalmente dal piano dati gestito (**Managed Service**), rendendo prevedibili RTO, RPO e costi per ciascun **HA Tier**.
- Le tabelle backup (`backup_targets`, `site_backups`, `app_stack_backups`) evolvono da configurazioni server-wide a entità tenant-scoped e multi-nodo capaci di pilotare restore automatici da qualsiasi **Node** sano del **Cluster**.
