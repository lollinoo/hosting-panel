# ADR 0049 — Orchestrazione Nativa tramite `docker-executor` su Mesh WireGuard (Senza Kubernetes né Swarm)

- **Stato:** `APPROVATO — architettura target`
- **Data:** 2026-12-17
- **Riferimento:** `GLOSSARY.md`, `HARNESS.md`, `ADR-0010`, `ADR-0035`, `ADR-0036`, `ADR-0048`, issue #554 (`DOCS-09`)

Lo scheduling multi-nodo, lo scaling orizzontale e il reconcile dei **Workload** sono implementati estendendo il **Control Plane** e `apps/docker-executor` direttamente sopra la **Docker Engine REST API** con connettività est-ovest su mesh **WireGuard** gestita dal pannello, invece di adottare Kubernetes/k3s, HashiCorp Nomad o Docker Swarm come substrato di orchestrazione.

---

## 1. Contesto e Decisione

Il repository dispone già di un runtime di esecuzione blindato (`apps/docker-executor`, utente dedicato `hp-executor`, unico processo autorizzato ad aprire `/var/run/docker.sock`) che compila `HCP-STACK` direttamente in chiamate Docker Engine REST API con hardening stretto (`CapDrop: ALL`, `no-new-privileges`, immagini digest-pinned, zero `docker compose` CLI). Inoltre i **Node** target sono VPS Linux eterogenee italiane, spesso di taglio contenuto (2–4 GB RAM) e prive di servizi cloud gestiti.

Si decide di **non introdurre un orchestratore container terzo**:

1. **Scheduler nel Control Plane:** il **Control Plane** gestisce il placement deterministico delle **Replica** sui **Node** in base a **Node Pool** (`dedicated`/`shared`), quote (**Pool Allocation**), vincoli di anti-affinity tra **Fault Domain** e **HA Tier**, orchestrando rolling update e reconcile loop.
2. **Esecuzione Locale Blindata:** `apps/docker-executor` resta il singolo confine di esecuzione su ciascun **Node**, ricevendo piani firmati e applicandoli tramite Docker Engine REST API senza dipendere da orchestratori esterni.
3. **Mesh Est-Ovest WireGuard:** la rete privata tra i **Node** di un **Cluster** è gestita dal pannello tramite **WireGuard** (nativo nel kernel Linux), rendendo la piattaforma indipendente da VLAN proprietarie del provider VPS e garantendo cifratura end-to-end sul traffico tra provider diversi.

---

## 2. Opzioni Considerate

- **Docker Swarm:** integrato in Docker Engine con overlay VXLAN e routing mesh pronti, ma caratterizzato da sviluppo stagnante, overlay VXLAN fragile su WAN eterogenee tra provider diversi, scarsa flessibilità su multi-tenancy/quote e forte attrito con i contratti di sicurezza e rete di `docker-executor`. Scartata.
- **k3s / Kubernetes o HashiCorp Nomad:** offrono ecosistemi maturi (operatori DB, scheduling, CNI), ma richiedono una riscrittura profonda di `docker-executor` e `HCP-STACK`, introducono un overhead fisso significativo di RAM/CPU (etcd, control plane, CNI) penalizzante su VPS piccole e alzano drasticamente la complessità operativa per un operatore VPS. Scartata.

---

## 3. Conseguenze

- **Riuso completo della postura di sicurezza:** restano invariati i confini di privilegio di `HARNESS.md`, `ADR-0010` e `ADR-0035`/`0036`, con impronta leggera compatibile con VPS italiane economiche.
- **Responsabilità diretta di orchestrazione:** il progetto assume la responsabilità esplicita di implementare, testare e mantenere lo scheduler multi-nodo, il rollout coordinato delle repliche, l'orchestrazione della mesh WireGuard e la rilevazione dei guasti (`ADR-0050`).
