# Domain Glossary

Canonical terms used across the codebase and documentation. Each term has one meaning; prefer these terms over legacy synonyms.

---

## Tenancy & Access

- **Platform Operator**: The hosting provider or infrastructure administrator (`infrastructure_admin`) who operates the **Control Plane**, manages **Cluster**s and **Node Pool**s, configures global services, and curates the workload catalog. _(Avoid: superadmin, root, infra admin)_
- **Tenant**: A logically isolated customer organization with its own users, **Pool Allocation**s, **Workload**s, and **Managed Service**s. _(Avoid: client, customer, account, organization)_
- **Pool Allocation**: The capacity budget granted to a **Tenant** within a **Node Pool**, capping compute, storage, **Workload**s, and **Managed Service**s across all **Replica**s. _(Avoid: host allocation, quota slice, plan limit)_

---

## Infrastructure Topology

- **Control Plane**: The central management layer (`apps/api`, `apps/web`, PostgreSQL 18) that holds desired platform state, enforces **Tenant** isolation, schedules **Workload**s, and coordinates failover and TLS issuance across **Cluster**s. _(Avoid: master, manager, hub)_
- **Data Plane**: The runtime layer that serves live traffic and runs customer containers (`hp-docker-executor`, `hp-host-agent`, Traefik ingress, and container workloads). It continues operating even if the **Control Plane** is offline (`CP-01`).
- **Node**: A single managed Linux server assigned one or more roles (`control-plane`, `edge`, `worker`, `data`) within a **Cluster**. _(Avoid: host, VPS, machine, agent)_
- **Fault Domain**: An independent physical failure boundary—such as a distinct hosting provider or private datacenter—whose outage does not cascade into another **Fault Domain**. _(Avoid: region, datacenter, availability zone)_
- **Node Pool**: A group of **Node**s sharing an isolation policy—either `dedicated` to a single **Tenant** or `shared` across multiple **Tenant**s (after passing all five isolation gates)—and placement rules. _(Avoid: server group, hosting mode, host tier)_
- **Cluster**: A group of **Node**s connected over a private encrypted WireGuard mesh that share **Workload** scheduling, traffic routing, and failover coordination under the **Control Plane**. _(Avoid: fleet, swarm, farm)_
- **Edge Node**: A **Node** at the public ingress boundary that terminates client TLS connections and forwards traffic over the private mesh to healthy **Workload** **Replica**s. _(Avoid: reverse proxy, load balancer, gateway)_

---

## Workloads & Availability

- **Workload**: A versioned application owned by a **Tenant**—either a managed WordPress site or a multi-service application stack created from an approved template—running as one or more **Replica**s under an **HA Tier**. _(Avoid: container, deployment)_
- **Replica**: A single running instance of a **Workload** scheduled onto a specific **Node**. _(Avoid: pod, copy)_
- **HA Tier**: The availability contract of a **Workload**:
  - `single` — One **Replica**, no automatic failover.
  - `warm-failover` — One active **Replica** with periodic sync (`5`, `15`, `30`, or `60` minutes) and automated standby promotion or restore.
  - `active-active` — Multiple live **Replica**s serving traffic concurrently across **Node**s.
- **Managed Service**: A platform-operated stateful service (`postgres-ha`, `mariadb-ha`, `s3-ha`, or `valkey-ha`) provisioned for a **Tenant** and bound to one or more **Workload**s. _(Avoid: addon, backing service)_

---

## Resilience & Protection

- **Fencing Epoch**: A monotonically increasing ownership counter assigned to a **Workload** or **Managed Service** so any previously active **Node** returning from a network partition rejects stale writes. _(Avoid: fencing token, lock version)_
- **Backup Target**: An encrypted restic storage destination—either S3-compatible object storage or a local directory—placed in a separate **Fault Domain** from the primary **Node** when required by a **Workload**'s **HA Tier**. _(Avoid: backup repo, snapshot store)_
