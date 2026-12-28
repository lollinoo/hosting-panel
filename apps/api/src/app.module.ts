import { OwnerBackupTargetsController } from "./controllers/owner-backup-targets.controller.js";
import { BackupSchedulesController } from "./controllers/backup-schedules.controller.js";
import { type DynamicModule, Module } from "@nestjs/common";
import { APP_FILTER } from "@nestjs/core";
import type { DatabaseClient } from "@hosting-panel/database";
import type { DockerExecutorPort } from "@hosting-panel/executor-contracts";
import { Phase1DisabledDockerExecutor } from "@hosting-panel/executor-contracts";
import type { AppFeatureFlags } from "@hosting-panel/contracts";
import type { HostAgentPort } from "@hosting-panel/host-agent-contracts";
import { Phase1DisabledHostAgent } from "@hosting-panel/host-agent-contracts";
import type { AppTemplateValidationOptions } from "@hosting-panel/policy-engine";
import { APP_FEATURE_GATE_TOKEN, resolveAppFeatureGate } from "./app-stacks/app-feature-gate.js";
import { AppStackBackupsService } from "./app-stacks/app-stack-backups.service.js";
import { AppStackBackupScheduleService } from "./app-stacks/app-stack-backup-schedule.service.js";
import { AppStackNightlyBackupsService } from "./app-stacks/app-stack-nightly-backups.service.js";
import { AppStackDomainsService } from "./app-stacks/app-stack-domains.service.js";
import { AppStackLinksApplier } from "./app-stacks/app-stack-links-applier.js";
import { AppStackLinksService } from "./app-stacks/app-stack-links.service.js";
import { AppStackObserverService } from "./app-stacks/app-stack-observer.service.js";
import { AppStackRuntime } from "./app-stacks/app-stack-runtime.js";
import { AdminAppStacksService } from "./app-stacks/admin-app-stacks.service.js";
import { AppStackDownloadsService } from "./app-stacks/app-stack-downloads.service.js";
import { AppStackFilesService } from "./app-stacks/app-stack-files.service.js";
import { AppStackTaskRuntime } from "./app-stacks/app-stack-task-runtime.js";
import { AppStackTaskSchedulerService } from "./app-stacks/app-stack-task-scheduler.service.js";
import { AppStackTasksService } from "./app-stacks/app-stack-tasks.service.js";
import { AppStacksService } from "./app-stacks/app-stacks.service.js";
import { RegistryLoginsService } from "./app-stacks/registry-logins.service.js";
import {
  APP_TEMPLATE_VALIDATION_OPTIONS_TOKEN,
  resolveAppTemplateValidationOptions,
} from "./app-templates/app-template-validation-options.js";
import { AppTemplatesService } from "./app-templates/app-templates.service.js";
import { ComposeImportService } from "./app-templates/compose-import.service.js";
import { AuthzContextService } from "./auth/authz-context.service.js";
import { ImpersonationService } from "./auth/impersonation.service.js";
import { LoginService } from "./auth/login.service.js";
import { OidcService } from "./auth/oidc.service.js";
import { PasswordResetService } from "./auth/password-reset.service.js";
import { EmailChangeService } from "./auth/email-change.service.js";
import { ChangeRequestsService } from "./auth/change-requests.service.js";
import { ChangeRequestsController } from "./controllers/change-requests.controller.js";
import { EmailChangeController } from "./controllers/email-change.controller.js";
import { SupportAccessService } from "./auth/support-access.service.js";
import { ApiExceptionFilter } from "./common/api-exception.filter.js";
import { AccountController } from "./controllers/account.controller.js";
import { AdminSitesController } from "./controllers/admin-sites.controller.js";
import { AdminSiteTemplatesController } from "./controllers/admin-site-templates.controller.js";
import { AdminAppTemplatesController } from "./controllers/admin-app-templates.controller.js";
import { AdminAppStacksController } from "./controllers/admin-app-stacks.controller.js";
import { AdminRegistryLoginsController } from "./controllers/admin-registry-logins.controller.js";
import { AppTemplatesController } from "./controllers/app-templates.controller.js";
import { AppStacksController } from "./controllers/app-stacks.controller.js";
import { AppStackDomainsController } from "./controllers/app-stack-domains.controller.js";
import { AppStackLinksController } from "./controllers/app-stack-links.controller.js";
import { AppStackTasksController } from "./controllers/app-stack-tasks.controller.js";
import { AdminImpersonationController } from "./controllers/admin-impersonation.controller.js";
import { AdminUsersController } from "./controllers/admin-users.controller.js";
import { AdminAuditController } from "./controllers/admin-audit.controller.js";
import { AdminBackupPoliciesController } from "./controllers/admin-backup-policies.controller.js";
import { AdminBackupTargetsController } from "./controllers/admin-backup-targets.controller.js";
import { CloudBackupsController } from "./controllers/cloud-backups.controller.js";
import { AdminBackupsController } from "./controllers/admin-backups.controller.js";
import { AdminBrandingController } from "./controllers/admin-branding.controller.js";
import { AdminMailRelayController } from "./controllers/admin-mail-relay.controller.js";
import { CustomerBrandingController } from "./controllers/customer-branding.controller.js";
import { BrandingController } from "./controllers/branding.controller.js";
import { AdminNotificationsController } from "./controllers/admin-notifications.controller.js";
import { NotificationsController } from "./controllers/notifications.controller.js";
import { AdminDnsProviderController } from "./controllers/admin-dns-provider.controller.js";
import { AdminHealthController } from "./controllers/admin-health.controller.js";
import { AdminLogsController } from "./controllers/admin-logs.controller.js";
import { AdminSiteTlsCertificatesController } from "./controllers/admin-site-tls-certificates.controller.js";
import { AdminTlsCertificatesController } from "./controllers/admin-tls-certificates.controller.js";
import { SiteTlsCertificatesController } from "./controllers/site-tls-certificates.controller.js";
import { AdminTerminalController } from "./controllers/admin-terminal.controller.js";
import { AdminFirewallController } from "./controllers/admin-firewall.controller.js";
import { AdminHostController } from "./controllers/admin-host.controller.js";
import { AdminUpdatesController } from "./controllers/admin-updates.controller.js";
import { FirewallService } from "./firewall/firewall.service.js";
import { UpdatesService } from "./updates/updates.service.js";
import { AdminHealthService } from "./health/admin-health.service.js";
import { AuthController } from "./controllers/auth.controller.js";
import { HealthController } from "./controllers/health.controller.js";
import { HostsController } from "./controllers/hosts.controller.js";
import { NodePoolsController } from "./controllers/node-pools.controller.js";
import { NodesController } from "./controllers/nodes.controller.js";
import { ManagedSitesController } from "./controllers/managed-sites.controller.js";
import { MeController } from "./controllers/me.controller.js";
import { OrganizationsController } from "./controllers/organizations.controller.js";
import { PasswordResetController } from "./controllers/password-reset.controller.js";
import { ServiceTemplatesController } from "./controllers/service-templates.controller.js";
import { SiteDomainsController } from "./controllers/site-domains.controller.js";
import { SiteDatabasesController } from "./controllers/site-databases.controller.js";
import { SiteBackupsController } from "./controllers/site-backups.controller.js";
import { SiteFilesController } from "./controllers/site-files.controller.js";
import { SiteSftpController } from "./controllers/site-sftp.controller.js";
import { SiteTypesController } from "./controllers/site-types.controller.js";
import { SiteWordpressController } from "./controllers/site-wordpress.controller.js";
import { SiteWordpressImportController } from "./controllers/site-wordpress-import.controller.js";
import { SupportAccessController } from "./controllers/support-access.controller.js";
import { DriftReconcilerService } from "./runtime/drift-reconciler.service.js";
import {
  CONTROL_PLANE_LEADER_OPTIONS_TOKEN,
  ControlPlaneLeaderService,
  type ControlPlaneLeaderOptions,
} from "./runtime/control-plane-leader.service.js";
import {
  CONTROL_PLANE_IDENTITY_TOKEN,
  createEphemeralControlPlaneIdentity,
  type ControlPlaneIdentity,
} from "./nodes/control-plane-identity.js";
import { ControlPlaneBootstrapService } from "./nodes/control-plane-bootstrap.service.js";
import {
  NodeProvisioningService,
  SSH_TRANSPORT_ADAPTER_TOKEN,
  type NodeProvisioningServiceOptions,
  type SshTransportAdapter,
} from "./nodes/node-provisioning.service.js";
import { NodeRouterService } from "./nodes/node-router.service.js";
import { NodeTunnelHubService } from "./nodes/node-tunnel-hub.service.js";
import { NodePoolsService } from "./nodes/node-pools.service.js";
import { NodesService } from "./nodes/nodes.service.js";
import { HostDrainService } from "./nodes/host-drain.service.js";
import { HostDrainApplier } from "./nodes/host-drain-applier.js";
import { WireguardReconcilerService } from "./nodes/wireguard-reconciler.service.js";
import { AdminTerminalService } from "./terminal/admin-terminal.service.js";
import { OutboxWorkerService } from "./runtime/outbox-worker.service.js";
import { SiteProvisioner } from "./runtime/site-provisioner.js";
import { BackupPoliciesService } from "./backups/backup-policies.service.js";
import { BackupSchedulerService } from "./backups/backup-scheduler.service.js";
import { WarmFailoverSyncSchedulerService } from "./backups/warm-failover-sync-scheduler.service.js";
import { BackupSettingsService } from "./backups/backup-settings.service.js";
import { BackupTargetsService } from "./backups/backup-targets.service.js";
import { SiteBackupsApplier } from "./backups/site-backups-applier.js";
import { SiteBackupsService } from "./backups/site-backups.service.js";
import { SiteRestoreService } from "./backups/site-restore.service.js";
import { SiteTemplatesService } from "./site-templates/site-templates.service.js";
import { ManagedSitesService } from "./sites/managed-sites.service.js";
import { SiteHaService } from "./sites/site-ha.service.js";
import { SiteMoveApplier } from "./sites/site-move-applier.js";
import { SiteFailoverRestoreApplier } from "./sites/site-failover-restore-applier.js";
import { LogReadGate } from "./sites/log-read-gate.js";
import { SiteDomainsApplier } from "./sites/site-domains-applier.js";
import { SiteFilesApplier } from "./sites/site-files-applier.js";
import { SiteDatabasesService } from "./sites/site-databases.service.js";
import { SiteFilesService } from "./sites/site-files.service.js";
import { SiteSftpService } from "./sites/site-sftp.service.js";
import { SiteWordpressService } from "./sites/site-wordpress.service.js";
import { SiteWordpressImportService } from "./sites/site-wordpress-import.service.js";
import {
  CONTROL_PLANE_CONFIG_TOKEN,
  DATABASE_CLIENT_TOKEN,
  DOCKER_EXECUTOR_TOKEN,
  DNS_LOOKUP_TOKEN,
  HOST_AGENT_TOKEN,
  NOTIFICATION_OUTBOUND_TOKEN,
  type ControlPlaneRuntimeConfig,
} from "./tokens.js";
import { createNodeDnsLookup, parseDnsResolvers, type DnsLookup } from "./sites/dns-check.js";
import { DomainReconcilerService } from "./sites/domain-reconciler.service.js";
import { SiteDomainsService } from "./sites/site-domains.service.js";
import { BrandingDomainsService } from "./branding/branding-domains.js";
import { BrandingDomainsController } from "./controllers/branding-domains.controller.js";
import { BrandingService } from "./branding/branding.service.js";
import { MailRelayService } from "./mail/mail-relay.service.js";
import { NotificationDispatchService } from "./notifications/notification-dispatch.service.js";
import { NotificationSenderService } from "./notifications/notification-sender.service.js";
import { NotificationSettingsService } from "./notifications/notification-settings.service.js";
import { createOutboundHttp, recordedServerAddresses, type OutboundHttpPort } from "./notifications/outbound-http.js";
import { DnsProviderService } from "./certificates/dns-provider.service.js";
import { TlsCertificatesService } from "./certificates/tls-certificates.service.js";
import { SiteTlsApplier } from "./certificates/site-tls-applier.js";
import { TlsPublishService } from "./certificates/tls-publish.service.js";
import {
  ACME_BROKER_OPTIONS,
  AcmeBrokerService,
  type AcmeBrokerOptions,
} from "./certificates/acme-broker.service.js";
import {
  DNS_RECORD_SYNC_PORT_TOKEN,
  EdgeDnsFailoverService,
  type DnsRecordSyncPort,
} from "./dns/edge-dns-failover.service.js";
import {
  EDGE_DNS_RECONCILER_OPTIONS_TOKEN,
  EdgeDnsReconcilerService,
  type EdgeDnsReconcilerOptions,
} from "./dns/edge-dns-reconciler.service.js";
import {
  LIVE_DNS_SYNC_OPTIONS_TOKEN,
  LiveDnsRecordSyncService,
} from "./dns/live-dns-record-sync.service.js";
import type { DnsProviderHttpOptions } from "./dns/providers/index.js";
import {
  EDGE_ROUTE_RECONCILER_OPTIONS_TOKEN,
  EdgeRouteReconcilerService,
  type EdgeRouteReconcilerOptions,
} from "./edge/edge-route-reconciler.service.js";
import { AcmeChallengeController } from "./controllers/acme-challenge.controller.js";
import { EdgeTlsDnsController } from "./controllers/edge-tls-dns.controller.js";
import { HaWorkloadsController } from "./controllers/ha-workloads.controller.js";
import { ManagedServicesService } from "./ha/managed-services.service.js";
import { QuorumFailoverService } from "./ha/quorum-failover.service.js";
import { FencingLeaseReconcilerService } from "./ha/fencing-lease-reconciler.service.js";
import { QuorumObserverLoopService } from "./ha/quorum-observer-loop.service.js";
import { TenantBackupKeysService } from "./ha/tenant-backup-keys.service.js";
import { WorkloadHaService } from "./ha/workload-ha.service.js";
import {
  TLS_VALIDATOR_OPTIONS,
  TlsCertificateValidator,
  TlsValidationGate,
  type TlsValidatorOptions,
} from "./certificates/tls-certificate-validator.js";

export interface AppModuleOptions {
  readonly config: ControlPlaneRuntimeConfig;
  readonly dbClient: DatabaseClient;
  readonly dockerExecutor?: DockerExecutorPort;
  readonly hostAgent?: HostAgentPort;
  readonly dnsLookup?: DnsLookup;
  /** Test seam of the certificate validator (clock, trust anchors); production registers `{}`. */
  readonly tlsValidatorOptions?: TlsValidatorOptions;
  /** Test seam of the centralized ACME v2 broker (directory URL, fetch implementation). */
  readonly acmeBrokerOptions?: AcmeBrokerOptions;
  /** Optional external DNS record sync port for edge DNS failover. */
  readonly dnsRecordSyncPort?: DnsRecordSyncPort;
  readonly liveDnsSyncOptions?: DnsProviderHttpOptions;
  readonly edgeDnsReconcilerOptions?: EdgeDnsReconcilerOptions;
  /** Tests only: HCP-SPEC-005 feature switches over those of the runtime backend; production registers the backend's own. */
  readonly appFeatures?: Partial<AppFeatureFlags>;
  /** Tests only: image allowlist rows for HCP-STACK/v1 validation; production registers `{}` (the code allowlist). */
  readonly appTemplateValidation?: AppTemplateValidationOptions;
  /** Tests only: what stands in for the calls to the outside; production builds the real module on the DNS lookup. */
  readonly notificationOutbound?: OutboundHttpPort;
  readonly controlPlaneIdentity?: ControlPlaneIdentity;
  readonly controlPlaneLeaderOptions?: ControlPlaneLeaderOptions;
  /** Tests only: fake SSH transport adapter for NodeProvisioningService. */
  readonly sshTransportAdapter?: SshTransportAdapter;
  readonly nodeProvisioningOptions?: NodeProvisioningServiceOptions;
  readonly edgeRouteReconcilerOptions?: EdgeRouteReconcilerOptions;
}

@Module({})
export class AppModule {
  public static register(options: AppModuleOptions): DynamicModule {
    const dockerExecutor = options.dockerExecutor ?? new Phase1DisabledDockerExecutor();
    const hostAgent = options.hostAgent ?? new Phase1DisabledHostAgent();

    return {
      module: AppModule,
      controllers: [
        HealthController,
        AuthController,
        MeController,
        AccountController,
        HostsController,
        ServiceTemplatesController,
        AdminAuditController,
        AdminImpersonationController,
        AdminUsersController,
        AdminSitesController,
        AdminSiteTemplatesController,
        SiteTypesController,
        OrganizationsController,
        ManagedSitesController,
        SiteDomainsController,
        SiteTlsCertificatesController,
        AdminSiteTlsCertificatesController,
        AdminTlsCertificatesController,
        SiteFilesController,
        SiteSftpController,
        SiteDatabasesController,
        SiteBackupsController,
        SiteWordpressController,
        SiteWordpressImportController,
        AdminMailRelayController,
        AdminBrandingController,
        BrandingController,
        BrandingDomainsController,
        CustomerBrandingController,
        AdminDnsProviderController,
        AdminBackupsController,
        OwnerBackupTargetsController,
        AdminBackupTargetsController,
        CloudBackupsController,
        AdminBackupPoliciesController,
        BackupSchedulesController,
        PasswordResetController,
        EmailChangeController,
        ChangeRequestsController,
        SupportAccessController,
        AdminHealthController,
        AdminLogsController,
        AdminTerminalController,
        AdminFirewallController,
        AdminHostController,
        AdminUpdatesController,
        AdminAppTemplatesController,
        AdminAppStacksController,
        AdminRegistryLoginsController,
        AppTemplatesController,
        AppStacksController,
        AppStackDomainsController,
        AppStackLinksController,
        AdminNotificationsController,
        NotificationsController,
        AppStackTasksController,
        NodesController,
        NodePoolsController,
        EdgeTlsDnsController,
        AcmeChallengeController,
        HaWorkloadsController,
      ],
      providers: [
        {
          provide: CONTROL_PLANE_CONFIG_TOKEN,
          useValue: options.config,
        },
        {
          provide: DATABASE_CLIENT_TOKEN,
          useValue: options.dbClient,
        },
        {
          provide: DOCKER_EXECUTOR_TOKEN,
          useValue: dockerExecutor,
        },
        {
          provide: HOST_AGENT_TOKEN,
          useValue: hostAgent,
        },
        {
          provide: DNS_LOOKUP_TOKEN,
          useValue: options.dnsLookup ?? createNodeDnsLookup(parseDnsResolvers(process.env["HP_DNS_RESOLVERS"])),
        },
        {
          provide: NOTIFICATION_OUTBOUND_TOKEN,
          useFactory: (dns: DnsLookup, dbClient: DatabaseClient): OutboundHttpPort =>
            options.notificationOutbound ?? createOutboundHttp(dns, () => recordedServerAddresses(dbClient.db)),
          inject: [DNS_LOOKUP_TOKEN, DATABASE_CLIENT_TOKEN],
        },
        {
          provide: TLS_VALIDATOR_OPTIONS,
          useValue: options.tlsValidatorOptions ?? {},
        },
        {
          provide: ACME_BROKER_OPTIONS,
          useValue: options.acmeBrokerOptions ?? {},
        },
        ...(options.liveDnsSyncOptions !== undefined
          ? [
              {
                provide: LIVE_DNS_SYNC_OPTIONS_TOKEN,
                useValue: options.liveDnsSyncOptions,
              },
            ]
          : []),
        LiveDnsRecordSyncService,
        options.dnsRecordSyncPort !== undefined
          ? {
              provide: DNS_RECORD_SYNC_PORT_TOKEN,
              useValue: options.dnsRecordSyncPort,
            }
          : {
              provide: DNS_RECORD_SYNC_PORT_TOKEN,
              useExisting: LiveDnsRecordSyncService,
            },
        ...(options.edgeDnsReconcilerOptions !== undefined
          ? [
              {
                provide: EDGE_DNS_RECONCILER_OPTIONS_TOKEN,
                useValue: options.edgeDnsReconcilerOptions,
              },
            ]
          : []),
        EdgeDnsReconcilerService,
        {
          provide: APP_FEATURE_GATE_TOKEN,
          useValue: resolveAppFeatureGate(options.config.runtimeBackend, options.appFeatures),
        },
        {
          provide: APP_TEMPLATE_VALIDATION_OPTIONS_TOKEN,
          useValue: resolveAppTemplateValidationOptions(options.appTemplateValidation),
        },
        {
          provide: CONTROL_PLANE_IDENTITY_TOKEN,
          useValue: options.controlPlaneIdentity ?? createEphemeralControlPlaneIdentity(),
        },
        ...(options.controlPlaneLeaderOptions !== undefined
          ? [
              {
                provide: CONTROL_PLANE_LEADER_OPTIONS_TOKEN,
                useValue: options.controlPlaneLeaderOptions,
              },
            ]
          : []),
        ControlPlaneLeaderService,
        ControlPlaneBootstrapService,
        ...(options.sshTransportAdapter !== undefined
          ? [
              {
                provide: SSH_TRANSPORT_ADAPTER_TOKEN,
                useValue: options.sshTransportAdapter,
              },
            ]
          : []),
        ...(options.nodeProvisioningOptions !== undefined
          ? [
              {
                provide: NodeProvisioningService,
                useFactory: (
                  dbClient: DatabaseClient,
                  nodesService: NodesService,
                  tunnelHub: NodeTunnelHubService,
                  bootstrapService: ControlPlaneBootstrapService,
                  wireguardReconciler: WireguardReconcilerService,
                  edgeRouteReconciler: EdgeRouteReconcilerService,
                  tlsPublish: TlsPublishService,
                  edgeDnsReconciler: EdgeDnsReconcilerService,
                ): NodeProvisioningService =>
                  new NodeProvisioningService(
                    dbClient,
                    nodesService,
                    tunnelHub,
                    bootstrapService,
                    options.sshTransportAdapter,
                    options.nodeProvisioningOptions,
                    wireguardReconciler,
                    edgeRouteReconciler,
                    tlsPublish,
                    edgeDnsReconciler,
                  ),
                inject: [
                  DATABASE_CLIENT_TOKEN,
                  NodesService,
                  NodeTunnelHubService,
                  ControlPlaneBootstrapService,
                  WireguardReconcilerService,
                  EdgeRouteReconcilerService,
                  TlsPublishService,
                  EdgeDnsReconcilerService,
                ],
              },
            ]
          : [NodeProvisioningService]),
        ...(options.edgeRouteReconcilerOptions !== undefined
          ? [
              {
                provide: EDGE_ROUTE_RECONCILER_OPTIONS_TOKEN,
                useValue: options.edgeRouteReconcilerOptions,
              },
            ]
          : []),
        EdgeRouteReconcilerService,
        NodeTunnelHubService,
        NodeRouterService,
        WireguardReconcilerService,
        NodesService,
        NodePoolsService,
        SiteHaService,
        SiteMoveApplier,
        SiteFailoverRestoreApplier,
        HostDrainService,
        HostDrainApplier,
        OidcService,
        AuthzContextService,
        ImpersonationService,
        LoginService,
        OutboxWorkerService,
        SiteProvisioner,
        SiteDomainsApplier,
        SiteTlsApplier,
        SiteFilesApplier,
        SiteBackupsApplier,
        ManagedSitesService,
        SiteTemplatesService,
        SiteDomainsService,
        SiteFilesService,
        SiteSftpService,
        SiteDatabasesService,
        SiteBackupsService,
        SiteRestoreService,
        SiteWordpressService,
        SiteWordpressImportService,
        BackupSettingsService,
        BackupTargetsService,
        BackupPoliciesService,
        BackupSchedulerService,
        WarmFailoverSyncSchedulerService,
        DriftReconcilerService,
        DomainReconcilerService,
        MailRelayService,
        BrandingService,
        BrandingDomainsService,
        DnsProviderService,
        TlsCertificateValidator,
        TlsValidationGate,
        TlsCertificatesService,
        TlsPublishService,
        AcmeBrokerService,
        EdgeDnsFailoverService,
        PasswordResetService,
        EmailChangeService,
        ChangeRequestsService,
        SupportAccessService,
        AdminHealthService,
        AdminTerminalService,
        FirewallService,
        UpdatesService,
        AppTemplatesService,
        ComposeImportService,
        RegistryLoginsService,
        AppStacksService,
        AppStackBackupsService,
        AppStackBackupScheduleService,
        AppStackNightlyBackupsService,
        AdminAppStacksService,
        AppStackDownloadsService,
        AppStackFilesService,
        AppStackDomainsService,
        AppStackLinksApplier,
        AppStackLinksService,
        AppStackRuntime,
        AppStackObserverService,
        NotificationSenderService,
        NotificationDispatchService,
        NotificationSettingsService,
        AppStackTasksService,
        AppStackTaskRuntime,
        AppStackTaskSchedulerService,
        ManagedServicesService,
        TenantBackupKeysService,
        WorkloadHaService,
        QuorumFailoverService,
        FencingLeaseReconcilerService,
        QuorumObserverLoopService,
        // One per app: site and stack log reads share the panel-wide caps (ADR 0026 limit 27).
        { provide: LogReadGate, useValue: new LogReadGate() },
        {
          provide: APP_FILTER,
          useClass: ApiExceptionFilter,
        },
      ],
      exports: [
        CONTROL_PLANE_CONFIG_TOKEN,
        DATABASE_CLIENT_TOKEN,
        DOCKER_EXECUTOR_TOKEN,
        HOST_AGENT_TOKEN,
        CONTROL_PLANE_IDENTITY_TOKEN,
        ControlPlaneLeaderService,
        ControlPlaneBootstrapService,
        ...(options.sshTransportAdapter !== undefined
          ? [
              {
                provide: SSH_TRANSPORT_ADAPTER_TOKEN,
                useValue: options.sshTransportAdapter,
              },
            ]
          : []),
        ...(options.nodeProvisioningOptions !== undefined
          ? [
              {
                provide: NodeProvisioningService,
                useFactory: (
                  dbClient: DatabaseClient,
                  nodesService: NodesService,
                  tunnelHub: NodeTunnelHubService,
                  bootstrapService: ControlPlaneBootstrapService,
                  wireguardReconciler: WireguardReconcilerService,
                  edgeRouteReconciler: EdgeRouteReconcilerService,
                  tlsPublish: TlsPublishService,
                  edgeDnsReconciler: EdgeDnsReconcilerService,
                ): NodeProvisioningService =>
                  new NodeProvisioningService(
                    dbClient,
                    nodesService,
                    tunnelHub,
                    bootstrapService,
                    options.sshTransportAdapter,
                    options.nodeProvisioningOptions,
                    wireguardReconciler,
                    edgeRouteReconciler,
                    tlsPublish,
                    edgeDnsReconciler,
                  ),
                inject: [
                  DATABASE_CLIENT_TOKEN,
                  NodesService,
                  NodeTunnelHubService,
                  ControlPlaneBootstrapService,
                  WireguardReconcilerService,
                  EdgeRouteReconcilerService,
                  TlsPublishService,
                  EdgeDnsReconcilerService,
                ],
              },
            ]
          : [NodeProvisioningService]),
        ...(options.edgeRouteReconcilerOptions !== undefined
          ? [
              {
                provide: EDGE_ROUTE_RECONCILER_OPTIONS_TOKEN,
                useValue: options.edgeRouteReconcilerOptions,
              },
            ]
          : []),
        EdgeRouteReconcilerService,
        NodeTunnelHubService,
        NodeRouterService,
        WireguardReconcilerService,
        NodesService,
        NodePoolsService,
        SiteHaService,
        SiteMoveApplier,
        SiteFailoverRestoreApplier,
        HostDrainService,
        HostDrainApplier,
        OidcService,
        AuthzContextService,
        OutboxWorkerService,
        DriftReconcilerService,
        DomainReconcilerService,
        MailRelayService,
        SiteSftpService,
        SiteDatabasesService,
        SiteBackupsService,
        SiteRestoreService,
        SiteWordpressService,
        BackupSchedulerService,
        WarmFailoverSyncSchedulerService,
        TlsPublishService,
        AcmeBrokerService,
        EdgeDnsFailoverService,
        LiveDnsRecordSyncService,
        EdgeDnsReconcilerService,
        AppStackRuntime,
        AppStackObserverService,
        AppStackTaskRuntime,
        AppStackTaskSchedulerService,
        ManagedServicesService,
        TenantBackupKeysService,
        WorkloadHaService,
        QuorumFailoverService,
        FencingLeaseReconcilerService,
        QuorumObserverLoopService,
        LogReadGate,
      ],
    };
  }
}
