# Hosting Panel

Multi-tenant container hosting platform that lets a **Platform Operator** orchestrate **Workload**s and **Managed Service**s across heterogeneous Linux **Node**s spanning multiple independent **Fault Domain**s.

## Language

### Tenancy & Access

**Platform Operator**:
The hosting provider or infrastructure administrator who operates the **Control Plane**, manages **Cluster**s and **Node Pool**s, and curates the approved workload catalog.
_Avoid_: Superadmin, root, infra admin

**Tenant**:
A logically isolated customer organization with its own users, **Pool Allocation**s, **Workload**s, and **Managed Service**s.
_Avoid_: Client, customer, account, organization

**Pool Allocation**:
The capacity budget granted to a **Tenant** within a specific **Node Pool**, capping total compute, storage, **Workload**s, and **Managed Service**s including **Replica** redundancy.
_Avoid_: Host allocation, quota slice, plan limit

### Infrastructure Topology

**Control Plane**:
The central management authority that holds desired platform state, enforces **Tenant** isolation, schedules **Workload**s, and coordinates failover and certificate issuance across **Cluster**s.
_Avoid_: Master, manager, hub, admin panel

**Node**:
A single managed Linux machine assigned one or more operational roles (`control-plane`, `edge`, `worker`, `data`) within a **Cluster**.
_Avoid_: Host, server, VPS, machine, agent

**Fault Domain**:
An independent physical failure boundary—such as a distinct hosting provider or private datacenter—whose outage does not cascade into another **Fault Domain**.
_Avoid_: Region, datacenter, provider, availability zone

**Node Pool**:
A homogeneous group of **Node**s sharing an isolation policy—either `dedicated` to a single **Tenant** or `shared` across multiple **Tenant**s—and placement constraints.
_Avoid_: Server group, hosting mode, host tier

**Cluster**:
A set of **Node**s connected across a private encrypted mesh that share **Workload** scheduling, traffic routing, and failover coordination under the **Control Plane**.
_Avoid_: Fleet, swarm, farm

**Edge Node**:
A **Node** serving at the public ingress boundary that terminates client TLS connections and forwards traffic to healthy **Workload** **Replica**s.
_Avoid_: Reverse proxy, load balancer, gateway

### Workloads & Availability

**Workload**:
A versioned application instance owned by a **Tenant**, created from a catalog template or an approved custom stack definition, running as one or more **Replica**s under a chosen **HA Tier**.
_Avoid_: Site, app, app stack, container, deployment

**Replica**:
A single running instance of a **Workload** scheduled onto a specific **Node**.
_Avoid_: Instance, pod, copy

**HA Tier**:
The availability contract of a **Workload**: `single` (one **Replica**, no automatic failover), `warm-failover` (one active **Replica** with automated standby promotion or restore), or `active-active` (multiple live **Replica**s serving traffic concurrently across **Node**s).
_Avoid_: SLA tier, redundancy level, failover mode

**Managed Service**:
A platform-operated stateful service—such as a high-availability database, cache, or object store—provisioned for a **Tenant** and bound to one or more **Workload**s.
_Avoid_: Addon, shared database, backing service

### Resilience & Protection

**Fencing Epoch**:
A monotonically increasing ownership counter assigned to a **Workload** so that any previously active **Node** returning from a network partition is rejected and halts stale writes.
_Avoid_: Fencing token, generation counter, lock version

**Backup Target**:
An encrypted storage destination for **Tenant** backups, placed in a separate **Fault Domain** from the primary **Node** whenever required by a **Workload**'s **HA Tier**.
_Avoid_: Backup repo, snapshot store, backup bucket
