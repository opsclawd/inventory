import { randomUUID } from 'node:crypto';
import type {
  FacilityAlertMetric,
  FacilityAlertSeverity,
  Prisma,
  PrismaClient,
} from '@prisma/client';
import { DomainRuleError } from '@/core/domain';
import {
  SafetyEnvelopeValidator,
  type FacilityTelemetryMetric,
} from '@/core/domain/facility';
import type {
  DispatchFacilityAlertInput,
  DispatchFacilityAlertResult,
  FacilityAlertIncidentView,
  FacilityTelemetryRollupView,
  IAlertDispatchPort,
  ITelemetryQueryPort,
  ListAlertIncidentsForLocationQuery,
  ListTelemetryRollupsForLocationQuery,
  ListTelemetryRollupsForLotQuery,
} from '@/core/ports/telemetry-and-edge.port';
import {
  type TenantExecutionContext,
  withTenantTransaction,
} from '@/infrastructure/db/tenant-transaction';
import {
  type AuthenticatedEdgeContext,
  generateEdgeToken,
} from './edge-token-auth';

export type FacilityOsErrorCode =
  | 'FACILITY_VALIDATION_ERROR'
  | 'FACILITY_SITE_FORBIDDEN'
  | 'FACILITY_RESOURCE_NOT_FOUND'
  | 'IDEMPOTENCY_KEY_CONFLICT'
  | 'EDGE_TOKEN_ALREADY_REVOKED';

export type FacilityOsErrorStatus = 400 | 403 | 404 | 409;

const FACILITY_OS_ERROR_STATUS: Readonly<
  Record<FacilityOsErrorCode, FacilityOsErrorStatus>
> = {
  FACILITY_VALIDATION_ERROR: 400,
  FACILITY_SITE_FORBIDDEN: 403,
  FACILITY_RESOURCE_NOT_FOUND: 404,
  IDEMPOTENCY_KEY_CONFLICT: 409,
  EDGE_TOKEN_ALREADY_REVOKED: 409,
};

/**
 * Typed fail-closed error for Facility OS repository and ingestion invariants.
 */
export class FacilityOsError extends Error {
  public readonly code: FacilityOsErrorCode;
  public readonly status: FacilityOsErrorStatus;
  public readonly details?: Readonly<Record<string, unknown>>;

  public constructor(
    code: FacilityOsErrorCode,
    message: string,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = 'FacilityOsError';
    this.code = code;
    this.status = FACILITY_OS_ERROR_STATUS[code];
    this.details = details;
  }
}

export interface IngestEdgeAlertCommand {
  readonly alertRuleId: string;
  readonly deviceId: string;
  readonly storageLocationId: string;
  readonly idempotencyKey: string;
  readonly triggeredAt: Date;
  readonly peakValueMilli: number;
  readonly notes: string | null;
}

export interface IngestEdgeAlertResult {
  readonly created: boolean;
  readonly incident: FacilityAlertIncidentView;
  readonly outboxEventId: string | null;
}

export interface IngestEdgeRollupCommand {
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
}

export interface IngestEdgeRollupResult {
  readonly created: boolean;
  readonly rollup: FacilityTelemetryRollupView;
}

export interface CreateEdgeTokenInput {
  readonly id?: string;
  readonly siteLocationId: string;
  readonly serviceUserId: string;
  readonly label: string;
  readonly expiresAt?: Date | null;
}

export interface CreateEdgeTokenResult {
  readonly tokenId: string;
  readonly organizationId: string;
  readonly siteLocationId: string;
  readonly serviceUserId: string;
  readonly label: string;
  readonly rawToken: string;
  readonly tokenHash: string;
  readonly expiresAt: Date | null;
}

export interface FacilityOsIngestionStore {
  ingestEdgeAlertIncident(
    edgeAuth: AuthenticatedEdgeContext,
    command: IngestEdgeAlertCommand,
  ): Promise<IngestEdgeAlertResult>;
  ingestEdgeTelemetryRollup(
    edgeAuth: AuthenticatedEdgeContext,
    command: IngestEdgeRollupCommand,
  ): Promise<IngestEdgeRollupResult>;
}

async function resolveRuntimePrisma(
  explicitPrisma?: PrismaClient,
): Promise<PrismaClient> {
  if (explicitPrisma) {
    return explicitPrisma;
  }
  const mod = await import('@/infrastructure/db/prisma');
  return mod.prisma;
}

function toIncidentView(row: {
  id: string;
  organizationId: string;
  alertRuleId: string;
  deviceId: string;
  storageLocationId: string;
  idempotencyKey: string;
  triggeredAt: Date;
  peakValueMilli: number;
  acknowledgedByUserId: string | null;
  acknowledgedAt: Date | null;
  acknowledgedByMembershipId: string | null;
  resolvedAt: Date | null;
  notes: string | null;
  createdAt: Date;
}): FacilityAlertIncidentView {
  return {
    id: row.id.toLowerCase(),
    organizationId: row.organizationId.toLowerCase(),
    alertRuleId: row.alertRuleId.toLowerCase(),
    deviceId: row.deviceId.toLowerCase(),
    storageLocationId: row.storageLocationId.toLowerCase(),
    idempotencyKey: row.idempotencyKey,
    triggeredAt: row.triggeredAt,
    peakValueMilli: row.peakValueMilli,
    acknowledgedByUserId: row.acknowledgedByUserId
      ? row.acknowledgedByUserId.toLowerCase()
      : null,
    acknowledgedAt: row.acknowledgedAt,
    acknowledgedByMembershipId: row.acknowledgedByMembershipId
      ? row.acknowledgedByMembershipId.toLowerCase()
      : null,
    resolvedAt: row.resolvedAt,
    notes: row.notes,
    createdAt: row.createdAt,
  };
}

function toRollupView(row: {
  id: string;
  organizationId: string;
  storageLocationId: string;
  cannabisLotId: string | null;
  blueprintVersionId: string | null;
  idempotencyKey: string | null;
  periodStart: Date;
  periodEnd: Date;
  avgTempMilliC: number;
  maxLightsOffRhMilliPct: number | null;
  avgLeafVpdMilliKpa: number;
  avgCo2Ppm: number | null;
  excursionCount: number;
  totalWhConsumed: number | null;
  createdAt: Date;
}): FacilityTelemetryRollupView {
  return {
    id: row.id.toLowerCase(),
    organizationId: row.organizationId.toLowerCase(),
    storageLocationId: row.storageLocationId.toLowerCase(),
    cannabisLotId: row.cannabisLotId ? row.cannabisLotId.toLowerCase() : null,
    blueprintVersionId: row.blueprintVersionId
      ? row.blueprintVersionId.toLowerCase()
      : null,
    idempotencyKey: row.idempotencyKey,
    periodStart: row.periodStart,
    periodEnd: row.periodEnd,
    avgTempMilliC: row.avgTempMilliC,
    maxLightsOffRhMilliPct: row.maxLightsOffRhMilliPct,
    avgLeafVpdMilliKpa: row.avgLeafVpdMilliKpa,
    avgCo2Ppm: row.avgCo2Ppm,
    excursionCount: row.excursionCount,
    totalWhConsumed: row.totalWhConsumed,
    createdAt: row.createdAt,
  };
}

/**
 * Production IAlertDispatchPort adapter writing transactional `FacilityAlertIncidentTriggered`
 * events to `shared.OutboxEvent` with tenant-namespaced `idempotencyKey`.
 */
export class OutboxAlertDispatchAdapter implements IAlertDispatchPort {
  private readonly explicitPrisma?: PrismaClient;
  private readonly idGenerator: () => string;

  public constructor(options?: {
    readonly prisma?: PrismaClient;
    readonly idGenerator?: () => string;
  }) {
    this.explicitPrisma = options?.prisma;
    this.idGenerator = options?.idGenerator ?? randomUUID;
  }

  public async dispatchIncidentTriggered(
    input: DispatchFacilityAlertInput,
  ): Promise<DispatchFacilityAlertResult> {
    const outboxEventId = this.idGenerator().toLowerCase();
    const organizationId = input.organizationId.toLowerCase();
    const idempotencyKey = `${organizationId}:facility-alert:${input.incident.id.toLowerCase()}`;
    const txClient =
      (input.tx as Prisma.TransactionClient | undefined) ??
      (await resolveRuntimePrisma(this.explicitPrisma));

    await txClient.outboxEvent.create({
      data: {
        id: outboxEventId,
        organizationId,
        aggregateType: 'FacilityAlertIncident',
        aggregateId: input.incident.id.toLowerCase(),
        eventType: 'FacilityAlertIncidentTriggered',
        idempotencyKey,
        payloadJson: {
          incidentId: input.incident.id.toLowerCase(),
          organizationId,
          alertRuleId: input.incident.alertRuleId.toLowerCase(),
          alertRuleName: input.alertRuleName,
          deviceId: input.incident.deviceId.toLowerCase(),
          storageLocationId: input.incident.storageLocationId.toLowerCase(),
          metric: input.metric,
          severity: input.severity,
          peakValueMilli: input.incident.peakValueMilli,
          triggeredAt: input.incident.triggeredAt.toISOString(),
        },
      },
    });

    return {
      outboxEventId,
      idempotencyKey,
    };
  }
}

export interface FacilityOsRepositoryOptions {
  readonly prisma?: PrismaClient;
  readonly alertDispatcher?: IAlertDispatchPort;
  readonly clock?: () => Date;
  readonly idGenerator?: () => string;
  readonly tenantContext?: TenantExecutionContext;
}

/**
 * Real Prisma repository for Facility OS ingestion, edge-token management, and telemetry queries.
 * All tenant reads/writes execute strictly inside `withTenantTransaction` as `erp_app_user`.
 */
export class FacilityOsRepository
  implements FacilityOsIngestionStore, ITelemetryQueryPort
{
  private readonly explicitPrisma?: PrismaClient;
  private readonly alertDispatcher: IAlertDispatchPort;
  private readonly clock: () => Date;
  private readonly idGenerator: () => string;
  private readonly tenantContext?: TenantExecutionContext;

  public constructor(options: FacilityOsRepositoryOptions = {}) {
    this.explicitPrisma = options.prisma;
    this.alertDispatcher =
      options.alertDispatcher ??
      new OutboxAlertDispatchAdapter({
        prisma: options.prisma,
        idGenerator: options.idGenerator,
      });
    this.clock = options.clock ?? (() => new Date());
    this.idGenerator = options.idGenerator ?? randomUUID;
    this.tenantContext = options.tenantContext;
  }

  /**
   * Returns a tenant-context-bound ITelemetryQueryPort view executing queries inside `withTenantTransaction`.
   */
  public forTenantContext(ctx: TenantExecutionContext): ITelemetryQueryPort {
    return new FacilityOsRepository({
      prisma: this.explicitPrisma,
      alertDispatcher: this.alertDispatcher,
      clock: this.clock,
      idGenerator: this.idGenerator,
      tenantContext: ctx,
    });
  }

  public async createEdgeToken(
    ctx: TenantExecutionContext,
    input: CreateEdgeTokenInput,
  ): Promise<CreateEdgeTokenResult> {
    const prismaClient = await resolveRuntimePrisma(this.explicitPrisma);
    const trimmedLabel = input.label.trim();
    if (trimmedLabel.length === 0) {
      throw new FacilityOsError(
        'FACILITY_VALIDATION_ERROR',
        'Edge token label must be non-empty.',
      );
    }

    const { rawToken, tokenHash } = generateEdgeToken();
    const tokenId = (input.id ?? this.idGenerator()).toLowerCase();
    const now = this.clock();

    const created = await withTenantTransaction(prismaClient, ctx, async (tx) => {
      return tx.facilityEdgeToken.create({
        data: {
          id: tokenId,
          organizationId: ctx.organizationId.toLowerCase(),
          siteLocationId: input.siteLocationId.toLowerCase(),
          serviceUserId: input.serviceUserId.toLowerCase(),
          tokenHash,
          label: trimmedLabel,
          expiresAt: input.expiresAt ?? null,
          createdAt: now,
          updatedAt: now,
        },
      });
    });

    return {
      tokenId: created.id.toLowerCase(),
      organizationId: created.organizationId.toLowerCase(),
      siteLocationId: created.siteLocationId.toLowerCase(),
      serviceUserId: created.serviceUserId.toLowerCase(),
      label: created.label,
      rawToken,
      tokenHash: created.tokenHash,
      expiresAt: created.expiresAt,
    };
  }

  public async ingestEdgeAlertIncident(
    edgeAuth: AuthenticatedEdgeContext,
    command: IngestEdgeAlertCommand,
  ): Promise<IngestEdgeAlertResult> {
    const prismaClient = await resolveRuntimePrisma(this.explicitPrisma);
    const organizationId = edgeAuth.organizationId.toLowerCase();
    const alertRuleId = command.alertRuleId.toLowerCase();
    const deviceId = command.deviceId.toLowerCase();
    const storageLocationId = command.storageLocationId.toLowerCase();
    const now = this.clock();
    const incidentId = this.idGenerator().toLowerCase();

    return withTenantTransaction(
      prismaClient,
      edgeAuth.tenantContext,
      async (tx) => {
        await tx.facilityEdgeToken.update({
          where: { id: edgeAuth.tokenId },
          data: { lastUsedAt: now, updatedAt: now },
        });

        const [tokenSiteLocation, targetLocation, alertRule, device] =
          await Promise.all([
            tx.storageLocation.findFirst({
              where: { organizationId, id: edgeAuth.siteLocationId },
              select: { id: true, siteCode: true },
            }),
            tx.storageLocation.findFirst({
              where: { organizationId, id: storageLocationId },
              select: { id: true, siteCode: true },
            }),
            tx.facilityAlertRule.findFirst({
              where: { organizationId, id: alertRuleId },
              select: {
                id: true,
                storageLocationId: true,
                name: true,
                metric: true,
                severity: true,
              },
            }),
            tx.facilityDevice.findFirst({
              where: { organizationId, id: deviceId },
              select: { id: true, storageLocationId: true },
            }),
          ]);

        if (!tokenSiteLocation) {
          throw new FacilityOsError(
            'FACILITY_SITE_FORBIDDEN',
            'Edge token site location is unavailable in this organization.',
          );
        }
        if (!targetLocation) {
          throw new FacilityOsError(
            'FACILITY_RESOURCE_NOT_FOUND',
            'Target StorageLocation not found in organization.',
          );
        }
        if (targetLocation.siteCode !== tokenSiteLocation.siteCode) {
          throw new FacilityOsError(
            'FACILITY_SITE_FORBIDDEN',
            'Edge gateway token cannot write telemetry for a different facility site.',
          );
        }
        if (!alertRule) {
          throw new FacilityOsError(
            'FACILITY_RESOURCE_NOT_FOUND',
            'FacilityAlertRule not found in organization.',
          );
        }
        if (!device) {
          throw new FacilityOsError(
            'FACILITY_RESOURCE_NOT_FOUND',
            'FacilityDevice not found in organization.',
          );
        }

        if (
          alertRule.storageLocationId.toLowerCase() !== storageLocationId ||
          device.storageLocationId.toLowerCase() !== storageLocationId
        ) {
          throw new DomainRuleError(
            'FACILITY_LOCATION_CONSISTENCY_MISMATCH',
            'alertRule, device, and storageLocationId must belong to the exact same room/location.',
            {
              storageLocationId,
              alertRuleLocationId: alertRule.storageLocationId.toLowerCase(),
              deviceLocationId: device.storageLocationId.toLowerCase(),
            },
          );
        }

        SafetyEnvelopeValidator.validateReading(
          alertRule.metric as FacilityTelemetryMetric,
          command.peakValueMilli,
          'peakValueMilli',
        );

        const insertedRows = await tx.$queryRaw<
          Array<{
            id: string;
            organizationId: string;
            alertRuleId: string;
            deviceId: string;
            storageLocationId: string;
            idempotencyKey: string;
            triggeredAt: Date;
            peakValueMilli: number;
            acknowledgedByUserId: string | null;
            acknowledgedAt: Date | null;
            acknowledgedByMembershipId: string | null;
            resolvedAt: Date | null;
            notes: string | null;
            createdAt: Date;
          }>
        >`
          INSERT INTO "facility"."FacilityAlertIncident" (
            "id",
            "organizationId",
            "alertRuleId",
            "deviceId",
            "storageLocationId",
            "idempotencyKey",
            "triggeredAt",
            "peakValueMilli",
            "notes",
            "createdAt"
          )
          VALUES (
            ${incidentId}::uuid,
            ${organizationId}::uuid,
            ${alertRuleId}::uuid,
            ${deviceId}::uuid,
            ${storageLocationId}::uuid,
            ${command.idempotencyKey},
            ${command.triggeredAt},
            ${command.peakValueMilli}::integer,
            ${command.notes},
            ${now}
          )
          ON CONFLICT ("organizationId", "idempotencyKey") DO NOTHING
          RETURNING
            "id"::text AS "id",
            "organizationId"::text AS "organizationId",
            "alertRuleId"::text AS "alertRuleId",
            "deviceId"::text AS "deviceId",
            "storageLocationId"::text AS "storageLocationId",
            "idempotencyKey",
            "triggeredAt",
            "peakValueMilli",
            "acknowledgedByUserId"::text AS "acknowledgedByUserId",
            "acknowledgedAt",
            "acknowledgedByMembershipId"::text AS "acknowledgedByMembershipId",
            "resolvedAt",
            "notes",
            "createdAt"
        `;

        const inserted = insertedRows[0];
        if (inserted) {
          const incident = toIncidentView(inserted);
          const dispatchResult =
            await this.alertDispatcher.dispatchIncidentTriggered({
              organizationId,
              incident,
              alertRuleName: alertRule.name,
              severity: alertRule.severity as `${FacilityAlertSeverity}`,
              metric: alertRule.metric as `${FacilityAlertMetric}`,
              tx,
            });
          return {
            created: true,
            incident,
            outboxEventId: dispatchResult.outboxEventId,
          };
        }

        const existing = await tx.facilityAlertIncident.findUnique({
          where: {
            organizationId_idempotencyKey: {
              organizationId,
              idempotencyKey: command.idempotencyKey,
            },
          },
        });

        if (!existing) {
          throw new FacilityOsError(
            'IDEMPOTENCY_KEY_CONFLICT',
            'Unable to resolve conflicting FacilityAlertIncident idempotencyKey.',
          );
        }

        if (
          existing.alertRuleId.toLowerCase() !== alertRuleId ||
          existing.deviceId.toLowerCase() !== deviceId ||
          existing.storageLocationId.toLowerCase() !== storageLocationId
        ) {
          throw new FacilityOsError(
            'IDEMPOTENCY_KEY_CONFLICT',
            'Idempotency key is already bound to a different alertRuleId, deviceId, or storageLocationId.',
          );
        }

        return {
          created: false,
          incident: toIncidentView(existing),
          outboxEventId: null,
        };
      },
    );
  }

  public async ingestEdgeTelemetryRollup(
    edgeAuth: AuthenticatedEdgeContext,
    command: IngestEdgeRollupCommand,
  ): Promise<IngestEdgeRollupResult> {
    const prismaClient = await resolveRuntimePrisma(this.explicitPrisma);
    const organizationId = edgeAuth.organizationId.toLowerCase();
    const storageLocationId = command.storageLocationId.toLowerCase();
    const cannabisLotId = command.cannabisLotId
      ? command.cannabisLotId.toLowerCase()
      : null;
    const blueprintVersionId = command.blueprintVersionId
      ? command.blueprintVersionId.toLowerCase()
      : null;
    const now = this.clock();
    const rollupId = this.idGenerator().toLowerCase();

    SafetyEnvelopeValidator.validateRollupMetrics({
      periodStart: command.periodStart,
      periodEnd: command.periodEnd,
      avgTempMilliC: command.avgTempMilliC,
      maxLightsOffRhMilliPct: command.maxLightsOffRhMilliPct,
      avgLeafVpdMilliKpa: command.avgLeafVpdMilliKpa,
      avgCo2Ppm: command.avgCo2Ppm,
      excursionCount: command.excursionCount,
      totalWhConsumed: command.totalWhConsumed,
    });

    return withTenantTransaction(
      prismaClient,
      edgeAuth.tenantContext,
      async (tx) => {
        await tx.facilityEdgeToken.update({
          where: { id: edgeAuth.tokenId },
          data: { lastUsedAt: now, updatedAt: now },
        });

        const [tokenSiteLocation, targetLocation] = await Promise.all([
          tx.storageLocation.findFirst({
            where: { organizationId, id: edgeAuth.siteLocationId },
            select: { id: true, siteCode: true },
          }),
          tx.storageLocation.findFirst({
            where: { organizationId, id: storageLocationId },
            select: { id: true, siteCode: true },
          }),
        ]);

        if (!tokenSiteLocation) {
          throw new FacilityOsError(
            'FACILITY_SITE_FORBIDDEN',
            'Edge token site location is unavailable in this organization.',
          );
        }
        if (!targetLocation) {
          throw new FacilityOsError(
            'FACILITY_RESOURCE_NOT_FOUND',
            'Target StorageLocation not found in organization.',
          );
        }
        if (targetLocation.siteCode !== tokenSiteLocation.siteCode) {
          throw new FacilityOsError(
            'FACILITY_SITE_FORBIDDEN',
            'Edge gateway token cannot write telemetry for a different facility site.',
          );
        }

        if (cannabisLotId !== null) {
          const lot = await tx.cannabisLot.findFirst({
            where: { organizationId, id: cannabisLotId },
            select: { id: true },
          });
          if (!lot) {
            throw new FacilityOsError(
              'FACILITY_RESOURCE_NOT_FOUND',
              'Referenced CannabisLot not found in organization.',
            );
          }
        }

        const insertedRows = await tx.$queryRaw<
          Array<{
            id: string;
            organizationId: string;
            storageLocationId: string;
            cannabisLotId: string | null;
            blueprintVersionId: string | null;
            idempotencyKey: string | null;
            periodStart: Date;
            periodEnd: Date;
            avgTempMilliC: number;
            maxLightsOffRhMilliPct: number | null;
            avgLeafVpdMilliKpa: number;
            avgCo2Ppm: number | null;
            excursionCount: number;
            totalWhConsumed: number | null;
            createdAt: Date;
          }>
        >`
          INSERT INTO "facility"."FacilityTelemetryRollup" (
            "id",
            "organizationId",
            "storageLocationId",
            "cannabisLotId",
            "blueprintVersionId",
            "idempotencyKey",
            "periodStart",
            "periodEnd",
            "avgTempMilliC",
            "maxLightsOffRhMilliPct",
            "avgLeafVpdMilliKpa",
            "avgCo2Ppm",
            "excursionCount",
            "totalWhConsumed",
            "createdAt"
          )
          VALUES (
            ${rollupId}::uuid,
            ${organizationId}::uuid,
            ${storageLocationId}::uuid,
            ${cannabisLotId}::uuid,
            ${blueprintVersionId}::uuid,
            ${command.idempotencyKey},
            (${command.periodStart}::timestamptz AT TIME ZONE 'UTC'),
            (${command.periodEnd}::timestamptz AT TIME ZONE 'UTC'),
            ${command.avgTempMilliC}::integer,
            ${command.maxLightsOffRhMilliPct}::integer,
            ${command.avgLeafVpdMilliKpa}::integer,
            ${command.avgCo2Ppm}::integer,
            ${command.excursionCount}::integer,
            ${command.totalWhConsumed}::integer,
            (${now}::timestamptz AT TIME ZONE 'UTC')
          )
          ON CONFLICT DO NOTHING
          RETURNING
            "id"::text AS "id",
            "organizationId"::text AS "organizationId",
            "storageLocationId"::text AS "storageLocationId",
            "cannabisLotId"::text AS "cannabisLotId",
            "blueprintVersionId"::text AS "blueprintVersionId",
            "idempotencyKey",
            "periodStart",
            "periodEnd",
            "avgTempMilliC",
            "maxLightsOffRhMilliPct",
            "avgLeafVpdMilliKpa",
            "avgCo2Ppm",
            "excursionCount",
            "totalWhConsumed",
            "createdAt"
        `;

        const inserted = insertedRows[0];
        if (inserted) {
          return {
            created: true,
            rollup: toRollupView(inserted),
          };
        }

        if (command.idempotencyKey !== null) {
          const existingByKey = await tx.facilityTelemetryRollup.findUnique({
            where: {
              organizationId_idempotencyKey: {
                organizationId,
                idempotencyKey: command.idempotencyKey,
              },
            },
          });
          if (
            existingByKey &&
            (existingByKey.storageLocationId.toLowerCase() !==
              storageLocationId ||
              existingByKey.periodStart.getTime() !==
                command.periodStart.getTime() ||
              existingByKey.periodEnd.getTime() !== command.periodEnd.getTime())
          ) {
            throw new FacilityOsError(
              'IDEMPOTENCY_KEY_CONFLICT',
              'Idempotency key is already bound to a different storageLocationId or rollup period.',
            );
          }
        }

        const existingByPeriod = await tx.facilityTelemetryRollup.findUnique({
          where: {
            organizationId_storageLocationId_periodStart_periodEnd: {
              organizationId,
              storageLocationId,
              periodStart: command.periodStart,
              periodEnd: command.periodEnd,
            },
          },
        });

        if (existingByPeriod) {
          return {
            created: false,
            rollup: toRollupView(existingByPeriod),
          };
        }

        throw new FacilityOsError(
          'IDEMPOTENCY_KEY_CONFLICT',
          'Idempotency key conflict while ingesting FacilityTelemetryRollup.',
        );
      },
    );
  }

  public async listTelemetryRollupsForLocation(
    query: ListTelemetryRollupsForLocationQuery,
  ): Promise<readonly FacilityTelemetryRollupView[]> {
    const prismaClient = await resolveRuntimePrisma(this.explicitPrisma);
    const run = async (client: Prisma.TransactionClient) => {
      const rows = await client.facilityTelemetryRollup.findMany({
        where: {
          organizationId: query.organizationId.toLowerCase(),
          storageLocationId: query.storageLocationId.toLowerCase(),
          ...(query.from || query.to
            ? {
                periodStart: {
                  ...(query.from ? { gte: query.from } : {}),
                  ...(query.to ? { lte: query.to } : {}),
                },
              }
            : {}),
        },
        orderBy: [{ periodStart: 'desc' }, { id: 'desc' }],
        take: query.limit ?? 100,
      });
      return rows.map(toRollupView);
    };

    if (!this.tenantContext) {
      throw new FacilityOsError(
        'FACILITY_VALIDATION_ERROR',
        'TenantExecutionContext is required for FacilityOsRepository telemetry queries; call forTenantContext(ctx).',
      );
    }

    return withTenantTransaction(prismaClient, this.tenantContext, run);
  }

  public async listTelemetryRollupsForLot(
    query: ListTelemetryRollupsForLotQuery,
  ): Promise<readonly FacilityTelemetryRollupView[]> {
    const prismaClient = await resolveRuntimePrisma(this.explicitPrisma);
    if (!this.tenantContext) {
      throw new FacilityOsError(
        'FACILITY_VALIDATION_ERROR',
        'TenantExecutionContext is required for FacilityOsRepository telemetry queries; call forTenantContext(ctx).',
      );
    }

    return withTenantTransaction(prismaClient, this.tenantContext, async (tx) => {
      const rows = await tx.facilityTelemetryRollup.findMany({
        where: {
          organizationId: query.organizationId.toLowerCase(),
          cannabisLotId: query.cannabisLotId.toLowerCase(),
        },
        orderBy: [{ periodStart: 'desc' }, { id: 'desc' }],
        take: query.limit ?? 100,
      });
      return rows.map(toRollupView);
    });
  }

  public async listAlertIncidentsForLocation(
    query: ListAlertIncidentsForLocationQuery,
  ): Promise<readonly FacilityAlertIncidentView[]> {
    const prismaClient = await resolveRuntimePrisma(this.explicitPrisma);
    if (!this.tenantContext) {
      throw new FacilityOsError(
        'FACILITY_VALIDATION_ERROR',
        'TenantExecutionContext is required for FacilityOsRepository telemetry queries; call forTenantContext(ctx).',
      );
    }

    return withTenantTransaction(prismaClient, this.tenantContext, async (tx) => {
      const rows = await tx.facilityAlertIncident.findMany({
        where: {
          organizationId: query.organizationId.toLowerCase(),
          storageLocationId: query.storageLocationId.toLowerCase(),
          ...(query.unresolvedOnly ? { resolvedAt: null } : {}),
        },
        orderBy: [{ triggeredAt: 'desc' }, { id: 'desc' }],
        take: query.limit ?? 100,
      });
      return rows.map(toIncidentView);
    });
  }
}

export function createProductionFacilityOsRepository(): FacilityOsRepository {
  return new FacilityOsRepository();
}
