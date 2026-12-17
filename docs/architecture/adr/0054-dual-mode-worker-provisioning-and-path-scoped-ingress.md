# ADR 0054 — Provisioning Dual-Mode dei Worker Node, Ingress Path-Scoped e TLS Pinning

- **Stato:** `APPROVATO — in implementazione`
- **Data:** 2026-12-17
- **Riferimento:** `ADR-0048` (Control Plane centrale e Worker Node outbound), `ADR-0049` (WireGuard mesh e NodeRouter), `HARNESS.md`, issue #567 (`FEAT-71`)

Per eliminare i passaggi manuali di preparazione delle VPS worker (installazione Docker CE, `wireguard-tools`, Node.js, tarball release, systemd) e risolvere i blocchi di connettività riscontrati in produzione/staging (`HTTP 404` su `/v1/nodes/enroll`, mancato raggiungimento del tunnel SSE persistente, rifiuto dei certificati ACME staging/privati), la piattaforma introduce un **Wizard di Provisioning Dual-Mode** (SSH automatico efimero + fallback 1-liner self-contained), espone in modo **path-scoped** i soli endpoint macchina-macchina del Control Plane su Traefik e applica **TLS CA/Certificate Pinning** senza mai disabilitare la verifica TLS.

---

## 1. Contesto e Decisioni

1. **Modalità Dual-Mode nel Wizard `/admin/hosts`:**
   - **Provisioning automatico via SSH dal pannello:** l'amministratore (`infrastructure_admin`) inserisce IP/hostname, porta e credenziali SSH efimere; il Control Plane esegue pre-flight e bootstrap idempotente con avanzamento live a 7 step.
   - **Fallback 1-liner (`curl ... | sudo bash`):** per nodi in datacenter privati dietro NAT o firewall restrittivi dove il Control Plane non raggiunge la porta SSH del worker, preservando pienamente l'invariante outbound-only di `ADR-0048`.
2. **Esposizione Path-Scoped degli Endpoint Nodo su Traefik (`hp-panel.yml`):**
   - `hp-api` mantiene il binding su loopback `127.0.0.1:4000` (per `hp-web`, `hp-accounts`, health check locali) e apre opzionalmente un listener interno sull'interfaccia `docker0` (`HP_API_INTERNAL_BIND_ADDRESS`, protetto da `nftables`: consentito solo da `docker0` e `br-*`).
   - Traefik (`hp-panel.yml`) instrada su `https://<panel-hostname>` ad alta priorità **esclusivamente** i 3 prefissi macchina-macchina verso `hp-api`:
     - `POST /v1/nodes/enroll`
     - `GET /v1/internal/node-tunnel/:nodeId/stream` e `POST /v1/internal/node-tunnel/:nodeId/reply/:requestId`
     - `GET /v1/nodes/bootstrap-script` (read-only, senza segreti, sempre allineato alla versione installata del Control Plane)
   - Tutte le altre route di `hp-api` (admin/customer/auth) restano inaccessibili da Internet e raggiungibili esclusivamente tramite il BFF `hp-web`.
3. **TLS CA / Certificate Pinning per ACME Staging e CA Private:**
   - Mai usare `curl -k` o `NODE_TLS_REJECT_UNAUTHORIZED=0`.
   - Quando il Control Plane espone un certificato non emesso da una CA pubblica fidata (es. `HP_ACME_STAGING=true` o certificato self-signed/CA privata), il Control Plane fornisce il certificato pubblico/CA e il suo fingerprint SHA-256.
   - Il bootstrap verifica il fingerprint, salva il file in `/etc/hosting-panel/cp-tls-ca.pem` (`0644`), usa `curl --cacert` e scrive `NODE_EXTRA_CA_CERTS=/etc/hosting-panel/cp-tls-ca.pem` in `/etc/hosting-panel/node.env` così che anche `hp-docker-executor` e `hp-host-agent` validino la connessione HTTPS persistente.
4. **Footprint Worker Leggero dalla Stessa Release Tarball (`bootstrap-worker.sh`):**
   - Usa la stessa release verificata SHA-256 (`hosting-panel-<v>-linux-x64.tar.gz`) e la stessa versione esatta di Node.js dichiarata in `RELEASE.json`.
   - Installa solo Docker CE (API >= 1.48), `wireguard-tools`, `nftables`, utenti di sistema (`hp-executor`, `hp-agent`, `hp-ipc`), `enroll-worker.sh`, `/etc/hosting-panel/worker-mode` e abilita esclusivamente `hp-docker-executor.service` e `hp-host-agent.service` (entrambi aggiornati con `EnvironmentFile=-/etc/hosting-panel/node.env`).
   - Non installa PostgreSQL 18, `hp-api`, `hp-web` né `hp_mariadb`.
5. **Sicurezza SSH nel Control Plane (`apps/api` + `HARNESS.md`):**
   - Usa la libreria pure-JS `ssh2` dentro `apps/api`: **zero** invocazioni `child_process` o shell locali sul Control Plane (invariante `HARNESS.md` preservato).
   - **Credenziali strettamente efimere (solo RAM):** supporto a Password o Chiave Privata SSH (+ passphrase opzionale), porta SSH custom e utente `root` o non-root con `sudo`. Le credenziali vengono azzerate al termine della sessione e non vengono mai scritte in PostgreSQL, DTO, audit log, outbox o log applicativi.
   - **Pre-flight TOFU obbligatorio:** lo Step 2 ispeziona il nodo remoto mostrando fingerprint SHA-256 della Host Key SSH, OS, architettura, CPU/RAM/disco, porta SSH e stato Docker/WireGuard; l'avvio del provisioning richiede la conferma esplicita del fingerprint e rifiuta la connessione in caso di mismatch.
   - **SSRF Guard (`infrastructure_admin` only):** blocca destinazioni loopback (`127.0.0.0/8`, `::1`), link-local e cloud metadata (`169.254.0.0/16`, `fe80::/10`, `0.0.0.0/8`, multicast); consente IP pubblici e RFC1918 privati per supportare VPS multi-provider e datacenter privati su VPN.
6. **Firewall `nftables` Role-Aware e WireGuard Mesh Non Bloccante:**
   - Il bootstrap worker rileva automaticamente la porta SSH attiva del nodo e la include nel ruleset `nftables` worker (evitando lockout su porte SSH custom), apre UDP `51820` per WireGuard, e apre TCP `80/443` solo se il nodo possiede il ruolo `edge` (con opzione `--skip-firewall` per firewall esterni).
   - Configura e tenta di attivare `wg-quick@hp-wg0`, ma se il firewall esterno del provider blocca UDP `51820` il bootstrap **non fallisce**: il canale di controllo HTTPS (`:443`) porta subito il nodo online e il wizard riporta uno stato diagnostico chiaro per l'apertura di UDP `51820` per il mesh data-plane.
7. **`hp-update` Worker-Aware e Upgrade Trasparente dei Control Plane Esistenti:**
   - `infra/linux/update.sh` rileva automaticamente la modalità worker (`/etc/hosting-panel/worker-mode`) aggiornando solo `hp-docker-executor` e `hp-host-agent` senza cercare `hp-api`, `hp-web`, PostgreSQL o `hp_mariadb`.
   - Sui Control Plane già installati, `hp-update` abilita automaticamente il binding interno `docker0:4000`, aggiorna le regole `nftables` per consentire il traffico Traefik → `hp-api:4000` dai bridge Docker e rigenera `hp-panel.yml` con il routing path-scoped.

---

## 2. Conseguenze

- L'onboarding di una VPS Linux pulita passa da una procedura manuale multi-step soggetta a errori a un wizard guidato a 4 step direttamente in `/admin/hosts` (con verifica automatica del tunnel outbound `executor` + `host-agent` e primo heartbeat).
- `HARNESS.md` registra `ssh2` come unica dipendenza consentita per il client SSH pure-JS in `apps/api` (senza eccezioni al divieto di `child_process`) e le nuove variabili d'ambiente approvate.
- `infra/release/build-release.mjs` include obbligatoriamente `bootstrap-worker.sh` (che renderizza dinamicamente il ruleset `nftables` role-aware del worker) ed `enroll-worker.sh` nell'archivio di release.
