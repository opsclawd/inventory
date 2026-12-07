/**
 * Phase 1 Facility OS Hexagonal Port Contracts (`ITelemetryQueryPort`, `IEdgeControlPort`, `IAlertDispatchPort`).
 *
 * Pure port module: zero runtime imports from Prisma, Next.js, Supabase, or infrastructure clients.
 */
import type { FacilityAlertMetric, FacilityAlertSeverity } from '@prisma/client';
import {
  SafetyEnvelopeValidator,
  type FacilityTelemetryMetric,
} from '@/core/domain/facility';

export type FacilityMetric = `${FacilityAlertMetric}`;
export type FacilitySeverity = `${FacilityAlertSeverity}`;

export interface FacilityTelemetryRollupView {
  readonly id: string;
  readonly organizationId: string;
  readonly storageLocationId: string;
  readonly cannabisLotId: string | null;
  readonly blueprintVersionId: string | null;
  readonly idempotencyKey: string | null;
  readonly periodStart: Date;
  readonly periodEnd: Date;
  readonly avgTempMilliC: number;
  readonly maxLightsOffRhMilliPct: number | null;
  readonly avgLeafVpdMilliKpa: number;
  readonly avgCo2Ppm: number | null;
  readonly excursionCount: number;
  readonly totalWhConsumed: number | null;
  readonly createdAt: Date;
}

export interface FacilityAlertIncidentView {
  readonly id: string;
  readonly organizationId: string;
  readonly alertRuleId: string;
  readonly deviceId: string;
  readonly storageLocationId: string;
  readonly idempotencyKey: string;
  readonly triggeredAt: Date;
  readonly peakValueMilli: number;
  readonly acknowledgedByUserId: string | null;
  readonly acknowledgedAt: Date | null;
  readonly acknowledgedByMembershipId: string | null;
  readonly resolvedAt: Date | null;
  readonly notes: string | null;
  readonly createdAt: Date;
}

export interface ListTelemetryRollupsForLocationQuery {
  readonly organizationId: string;
  readonly storageLocationId: string;
  readonly from?: Date;
  readonly to?: Date;
  readonly limit?: number;
}

export interface ListTelemetryRollupsForLotQuery {
  readonly organizationId: string;
  readonly cannabisLotId: string;
  readonly limit?: number;
}

export interface ListAlertIncidentsForLocationQuery {
  readonly organizationId: string;
  readonly storageLocationId: string;
  readonly unresolvedOnly?: boolean;
  readonly limit?: number;
}

/**
 * Read-only telemetry query port for Facility OS rooms, alert incidents, and lot environmental summaries.
 */
export interface ITelemetryQueryPort {
  listTelemetryRollupsForLocation(
    query: ListTelemetryRollupsForLocationQuery,
  ): Promise<readonly FacilityTelemetryRollupView[]>;
  listTelemetryRollupsForLot(
    query: ListTelemetryRollupsForLotQuery,
  ): Promise<readonly FacilityTelemetryRollupView[]>;
  listAlertIncidentsForLocation(
    query: ListAlertIncidentsForLocationQuery,
  ): Promise<readonly FacilityAlertIncidentView[]>;
}

export interface EdgeControlCommand {
  readonly organizationId: string;
  readonly storageLocationId: string;
  readonly deviceId: string;
  readonly metric: FacilityMetric;
  readonly targetValueMilli: number;
  readonly requestedByUserId: string;
  readonly reason: string;
}

export interface EdgeControlDecision {
  readonly accepted: boolean;
  readonly executed: boolean;
  readonly mode: 'READ_ONLY' | 'ACTUATION_ENABLED';
  readonly reasonCode:
    | 'PHASE1_READ_ONLY_MODE'
    | 'SAFETY_ENVELOPE_CLAMP_REJECTED';
  readonly envelopeWithinBounds: boolean;
  readonly validatedSetpointMilli: number;
  readonly clampBounds: {
    readonly minMilli: number;
    readonly maxMilli: number;
  };
}

/**
 * Actuation seam for future Phase 2/3 PLC/edge control. Phase 1 binds ReadOnlyNoOpAdapter exclusively.
 */
export interface IEdgeControlPort {
  readonly mode: 'READ_ONLY' | 'ACTUATION_ENABLED';
  requestSetpointAdjustment(
    command: EdgeControlCommand,
  ): Promise<EdgeControlDecision>;
}

/**
 * Phase 1 read-only safety boundary for IEdgeControlPort.
 * Validates candidate setpoints against SafetyEnvelopeValidator without ever actuating physical hardware.
 */
export class ReadOnlyNoOpAdapter implements IEdgeControlPort {
  public readonly mode = 'READ_ONLY' as const;

  public async requestSetpointAdjustment(
    command: EdgeControlCommand,
  ): Promise<EdgeControlDecision> {
    const validation = SafetyEnvelopeValidator.validateSetpoint(
      command.metric as FacilityTelemetryMetric,
      command.targetValueMilli,
      'targetValueMilli',
    );

    return {
      accepted: false,
      executed: false,
      mode: this.mode,
      reasonCode: 'PHASE1_READ_ONLY_MODE',
      envelopeWithinBounds: validation.valid,
      validatedSetpointMilli: validation.clampedMilli,
      clampBounds: {
        minMilli: validation.minMilli,
        maxMilli: validation.maxMilli,
      },
    };
  }
}

export interface DispatchFacilityAlertInput {
  readonly organizationId: string;
  readonly incident: FacilityAlertIncidentView;
  readonly alertRuleName: string;
  readonly severity: FacilitySeverity;
  readonly metric: FacilityMetric;
  readonly tx?: unknown;
}

export interface DispatchFacilityAlertResult {
  readonly outboxEventId: string;
  readonly idempotencyKey: string;
}

/**
 * Transactional alert notification dispatch port (wired to OutboxAlertDispatchAdapter in production).
 */
export interface IAlertDispatchPort {
  dispatchIncidentTriggered(
    input: DispatchFacilityAlertInput,
  ): Promise<DispatchFacilityAlertResult>;
}
