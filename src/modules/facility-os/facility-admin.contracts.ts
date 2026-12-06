import type {
  FacilityAlertMetric,
  FacilityAlertSeverity,
  LocationOperationalStatus,
} from '@prisma/client';
import type { TenantExecutionContext } from '@/infrastructure/db/tenant-transaction';
import type { EdgeTokenStatus } from './edge-token-auth';

export type { EdgeTokenStatus };

export interface FacilityEdgeTokenSummary {
  readonly id: string;
  readonly organizationId: string;
  readonly siteLocationId: string;
  readonly siteCode: string;
  readonly siteLocationName: string;
  readonly serviceUserId: string;
  readonly label: string;
  readonly fingerprint: string;
  readonly status: EdgeTokenStatus;
  readonly lastUsedAt: string | null;
  readonly expiresAt: string | null;
  readonly revokedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface FacilitySiteLocationOption {
  readonly id: string;
  readonly siteCode: string;
  readonly zoneCode: string;
  readonly label: string;
  readonly locationOperationalStatus: LocationOperationalStatus;
}

export interface ListEdgeTokensAndLocationsResult {
  readonly tokens: readonly FacilityEdgeTokenSummary[];
  readonly siteLocations: readonly FacilitySiteLocationOption[];
}

export interface MintEdgeTokenRepoInput {
  readonly label: string;
  readonly siteLocationId: string;
  readonly expiresAt: Date | null;
  readonly serviceUserId?: string;
}

export interface MintEdgeTokenResult {
  readonly token: FacilityEdgeTokenSummary;
  readonly rawToken: string;
  readonly auditId: string;
}

export interface RotateEdgeTokenRepoInput {
  readonly tokenId: string;
  readonly label?: string;
  readonly expiresAt?: Date | null;
}

export interface RotateEdgeTokenResult {
  readonly revokedToken: FacilityEdgeTokenSummary;
  readonly newToken: FacilityEdgeTokenSummary;
  readonly rawToken: string;
  readonly auditId: string;
}

export interface RevokeEdgeTokenRepoInput {
  readonly tokenId: string;
  readonly reason?: string;
}

export interface RevokeEdgeTokenResult {
  readonly changed: boolean;
  readonly token: FacilityEdgeTokenSummary;
  readonly auditId: string | null;
}

export type AlertIncidentFeedFilter =
  | 'all'
  | 'unacknowledged'
  | 'acknowledged'
  | 'resolved';

export interface FacilityAlertIncidentFeedItem {
  readonly id: string;
  readonly organizationId: string;
  readonly alertRuleId: string;
  readonly alertRuleName: string;
  readonly metric: `${FacilityAlertMetric}`;
  readonly severity: `${FacilityAlertSeverity}`;
  readonly deviceId: string;
  readonly deviceDisplayName: string;
  readonly externalDeviceId: string;
  readonly storageLocationId: string;
  readonly siteCode: string;
  readonly zoneCode: string;
  readonly locationLabel: string;
  readonly idempotencyKey: string;
  readonly triggeredAt: string;
  readonly peakValueMilli: number;
  readonly acknowledgedAt: string | null;
  readonly acknowledgedByMembershipId: string | null;
  readonly acknowledgedByUserId: string | null;
  readonly resolvedAt: string | null;
  readonly notes: string | null;
  readonly createdAt: string;
}

export interface AcknowledgeAlertIncidentRepoInput {
  readonly incidentId: string;
  readonly notes?: string;
}

export interface AcknowledgeAlertIncidentResult {
  readonly changed: boolean;
  readonly incident: FacilityAlertIncidentFeedItem;
  readonly auditId: string | null;
}

export interface FacilityAdminRepository {
  listEdgeTokensAndLocations(
    ctx: TenantExecutionContext,
  ): Promise<ListEdgeTokensAndLocationsResult>;
  mintEdgeToken(
    ctx: TenantExecutionContext,
    input: MintEdgeTokenRepoInput,
  ): Promise<MintEdgeTokenResult>;
  rotateEdgeToken(
    ctx: TenantExecutionContext,
    input: RotateEdgeTokenRepoInput,
  ): Promise<RotateEdgeTokenResult>;
  revokeEdgeToken(
    ctx: TenantExecutionContext,
    input: RevokeEdgeTokenRepoInput,
  ): Promise<RevokeEdgeTokenResult>;
  listAlertIncidents(
    ctx: TenantExecutionContext,
    query: {
      readonly status: AlertIncidentFeedFilter;
      readonly limit: number;
    },
  ): Promise<readonly FacilityAlertIncidentFeedItem[]>;
  acknowledgeAlertIncident(
    ctx: TenantExecutionContext,
    input: AcknowledgeAlertIncidentRepoInput,
  ): Promise<AcknowledgeAlertIncidentResult>;
}
