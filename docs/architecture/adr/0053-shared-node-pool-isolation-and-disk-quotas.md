# ADR 0053 — Isolamento dei Node Pool Condivisi, Chiusura di ADR-0011 (XFS `pquota` / ZFS) e Quote per Pool

- **Stato:** `APPROVATO — architettura target`
- **Data:** 2026-12-17
- **Riferimento:** `GLOSSARY.md`, `ADR-0007` (soddisfa i 5 Security Gate), `ADR-0011` (**chiuso da questo ADR**), `ADR-0012` (rispetta il confine su kernel condiviso), issue #554 (`DOCS-09`)

Per abilitare il multi-tenancy reale senza compromettere sicurezza né portabilità su VPS italiane eterogenee, la piattaforma adotta **Node Pool** ibridi (`dedicated` e `shared`), chiude `ADR-0011` scegliendo **XFS Project Quotas (`pquota`)** come standard minimo per i nodi `shared` (con supporto opzionale **ZFS `refquota`**) e sposta le quote al livello **Pool Allocation** per `(Tenant, Node Pool)`.

---

## 1. Contesto e Decisione

Sebbene schema database e motore RBAC/ABAC siano multi-tenant fin dalla Fase 1 (`ADR-0004`), l'esecuzione multi-tenant sullo stesso host è rimasta bloccata (`sharedHostingEnabled: false`, `409 SHARED_MODE_GATED`) perché `ADR-0011` (quote disco rigide non aggirabili) era `OPEN` e i 5 gate di `ADR-0007` mancavano di una scelta tecnologica portabile su VPS Linux generiche (spesso prive di nested KVM o moduli kernel ZFS preinstallati).

Decisioni adottate:

1. **Node Pool Ibridi (`dedicated` e `shared`):**
   Il **Control Plane** è multi-tenant fin dal giorno 1. Ogni **Node** appartiene a un **Node Pool** con politica esplicita:
   - `dedicated`: assegnato a un solo **Tenant** (sfruttabile subito in sicurezza senza barriere di kernel condiviso).
   - `shared`: ospita più **Tenant** sullo stesso **Node**, ma l'ammissione del Node nel pool è consentita solo se `host-agent` verifica automaticamente tutti i prerequisiti di isolamento sottoelencati (altrimenti il Node resta bloccato come `SHARED_MODE_GATED`).
2. **Chiusura di `ADR-0011` — Standard di Quote Disco Hard:**
   Lo standard minimo obbligatorio per lo storage volumi sui **Node** in pool `shared` è **XFS con Project Quotas (`pquota` / `prjquota`)**, nativo nel kernel Linux mainline e configurabile anche su una partizione/volume dedicato su qualsiasi VPS Ubuntu/Debian. **ZFS con `refquota`** è supportato come backend opzionale alternativo sugli host che lo dispongono (es. DC Privato o bare-metal).
3. **Soddisfacimento Completo dei 5 Gate di `ADR-0007` e Rispetto di `ADR-0012`:**
   Per entrare in un pool `shared`, ogni **Node** deve soddisfare e dimostrare via `host-agent`: (1) quote disco hard XFS `pquota` o ZFS `refquota`, (2) cgroup v2 completo con limiti CPU/RAM/IOPS, (3) reti Docker isolate per-Workload/Tenant, (4) `userns-remap` + hardening container (`CapDrop: ALL`, `no-new-privileges`, blocco SMTP diretto), (5) catalogo ristretto verificato (`ADR-0052`). Nel rispetto di `ADR-0012`, i **Workload** non fidati, con Compose custom o requisiti di isolamento hardware/kernel restano instradati su pool `dedicated`.
4. **Quote Multi-Nodo (`Pool Allocation`):**
   `resource_quotas` evolve dal riferimento a un singolo host (`host_allocation_id`) a **Pool Allocation** per coppia `(Tenant, Node Pool)` con un tetto globale opzionale per **Tenant**. L'admission control (`packages/policy-engine/src/quota-admission.ts`) contabilizza deterministicamente le risorse di tutte le **Replica** richieste dall'**HA Tier** (es. 2 repliche `active-active` consumano 2× CPU/RAM).

---

## 2. Opzioni Considerate

- **ZFS obbligatorio su tutti i Node `shared`:** offre snapshot e compressione eccellenti, ma fallisce o diventa fragile su VPS con kernel bloccati o moduli DKMS limitati di alcuni provider italiani. Scartata come requisito obbligatorio (mantenuta come opzione supportata).
- **Micro-VM Kata Containers o gVisor obbligatori su tutti i Node `shared`:** offrono isolamento syscall/kernel più forte, ma Kata richiede nested virtualization (KVM) spesso assente su VPS standard, mentre gVisor introduce incompatibilità e overhead su stack PHP/DB/Node eterogenei. Scartata come baseline obbligatoria.
- **Solo Node Dedicati senza pool `shared`:** elimina il rischio di noisy-neighbor ma impedisce di vendere piani economici ad alta densità. Scartata.
- **Quote solo per singolo Workload senza budget di Tenant/Pool:** impedisce piani a pacchetto risorse e complica la protezione dalla saturazione del pool. Scartata.

---

## 3. Conseguenze

- `ADR-0011` passa formalmente da `OPEN — prima di Shared` a **chiuso da `ADR-0053`**.
- `apps/host-agent` dovrà esporre una sonda di conformità `shared-readiness` (filesystem `pquota`/ZFS, cgroup v2 I/O, `userns-remap`) usata dal **Control Plane** come gate bloccante all'enrollment del **Node** in un **Node Pool** `shared`.
- `packages/policy-engine` e lo schema DB evolvono `host_allocations` / `resource_quotas` in **Pool Allocation** compatibili con lo scheduling multi-nodo e multi-replica.
