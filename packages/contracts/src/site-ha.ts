import { z } from "zod";
import {
  HaTierSchema,
  ManagedServiceDtoSchema,
  SiteManagedServiceBindingDtoSchema,
  SiteReplicaDtoSchema,
  WARM_FAILOVER_INTERVAL_MINUTES,
  WarmFailoverIntervalMinutesSchema,
  type WarmFailoverIntervalMinutes,
} from "./ha-workloads.js";
import { OperationStatusSchema } from "./operations.js";
import { HostingModeSchema } from "./resources.js";

export {
  WARM_FAILOVER_INTERVAL_MINUTES,
  WarmFailoverIntervalMinutesSchema,
  type WarmFailoverIntervalMinutes,
};

const IsoDateTimeSchema = z.string().datetime({ offset: true });

export const SiteAvailabilityTargetHostDtoSchema = z.object({
  hostId: z.string().min(1),
  name: z.string().min(1),
  hostname: z.string().min(1),
  faultDomainId: z.string().min(1).nullable(),
  faultDomainName: z.string().min(1).nullable(),
  nodePoolId: z.string().min(1).nullable(),
  hostingMode: HostingModeSchema,
  tunnelConnected: z.boolean(),
});
export type SiteAvailabilityTargetHostDto = z.infer<typeof SiteAvailabilityTargetHostDtoSchema>;

export const SiteAvailabilityS3TargetDtoSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  faultDomainId: z.string().min(1).nullable(),
  faultDomainName: z.string().min(1).nullable(),
  enabled: z.boolean(),
  distinctFaultDomain: z.boolean(),
});
export type SiteAvailabilityS3TargetDto = z.infer<typeof SiteAvailabilityS3TargetDtoSchema>;

export const SiteAvailabilityDtoSchema = z.object({
  siteId: z.string().min(1),
  organizationId: z.string().min(1).optional(),
  clusterId: z.string().min(1).nullable().optional(),
  haTier: HaTierSchema,
  fencingEpoch: z.number().int().min(1),
  nodePoolId: z.string().min(1).nullable(),
  warmFailoverTargetId: z.string().min(1).nullable(),
  warmFailoverTargetName: z.string().min(1).nullable(),
  warmFailoverIntervalMinutes: WarmFailoverIntervalMinutesSchema.nullable(),
  lastWarmSyncAt: IsoDateTimeSchema.nullable(),
  hostId: z.string().min(1).nullable(),
  hostName: z.string().min(1).nullable(),
  hostHostname: z.string().min(1).nullable(),
  faultDomainId: z.string().min(1).nullable(),
  faultDomainName: z.string().min(1).nullable(),
  healthyWorkerCount: z.number().int().min(0),
  eligibleTargetHosts: z.array(SiteAvailabilityTargetHostDtoSchema),
  eligibleS3Targets: z.array(SiteAvailabilityS3TargetDtoSchema),
  bindings: z.array(SiteManagedServiceBindingDtoSchema).optional(),
  replicas: z.array(SiteReplicaDtoSchema).optional(),
  eligibleExternalServices: z.array(ManagedServiceDtoSchema).optional(),
});
export type SiteAvailabilityDto = z.infer<typeof SiteAvailabilityDtoSchema>;

export const ConfigureSiteAvailabilityInputSchema = z
  .object({
    haTier: HaTierSchema,
    warmFailoverTargetId: z.string().min(1).max(128).nullable().optional(),
    warmFailoverIntervalMinutes: WarmFailoverIntervalMinutesSchema.nullable().optional(),
    nodePoolId: z.string().min(1).max(128).nullable().optional(),
  })
  .strict();
export type ConfigureSiteAvailabilityInput = z.infer<typeof ConfigureSiteAvailabilityInputSchema>;

export const MoveSiteInputSchema = z
  .object({
    targetHostId: z.string().min(1).max(128),
    backupTargetId: z.string().min(1).max(128).optional(),
  })
  .strict();
export type MoveSiteInput = z.infer<typeof MoveSiteInputSchema>;

export const SiteMoveAcceptedDtoSchema = z.object({
  operationId: z.string().min(1),
  status: OperationStatusSchema,
  siteId: z.string().min(1),
  sourceHostId: z.string().min(1),
  targetHostId: z.string().min(1),
  backupTargetId: z.string().min(1),
});
export type SiteMoveAcceptedDto = z.infer<typeof SiteMoveAcceptedDtoSchema>;

export const DrainHostInputSchema = z
  .object({
    targetHostId: z.string().min(1).max(128).optional(),
    backupTargetId: z.string().min(1).max(128).optional(),
  })
  .strict();
export type DrainHostInput = z.infer<typeof DrainHostInputSchema>;

export const HostDrainAcceptedDtoSchema = z.object({
  operationId: z.string().min(1),
  status: OperationStatusSchema,
  hostId: z.string().min(1),
  hostedSiteCount: z.number().int().min(0),
});
export type HostDrainAcceptedDto = z.infer<typeof HostDrainAcceptedDtoSchema>;

export const ResumeHostInputSchema = z.object({}).strict();
export type ResumeHostInput = z.infer<typeof ResumeHostInputSchema>;
