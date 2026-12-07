import { randomUUID } from 'node:crypto';
import {
  LocationOperationalStatus,
  type FacilityAlertMetric,
  type FacilityAlertSeverity,
  type PrismaClient,
} from '@prisma/client';
import {
  type TenantExecutionContext,
  withTenantTransaction,
} from '@/infrastructure/db/tenant-transaction';
import { AuthError } from '@/modules/shared-ops/auth/auth.contracts';
import {
  computeEdgeTokenStatus,
  deriveEdgeTokenFingerprint,
  generateEdgeToken,
} from './edge-token-auth';
import { FacilityOsError } from './facility-os.repository';
import type {
  AcknowledgeAlertIncidentRepoInput,
  AcknowledgeAlertIncidentResult,
  AlertIncidentFeedFilter,
  FacilityAdminRepository,
  FacilityAlertIncidentFeedItem,
  FacilityEdgeTokenSummary,
  FacilitySiteLocationOption,
  ListEdgeTokensAndLocationsResult,
  MintEdgeTokenRepoInput,
  MintEdgeTokenResult,
  RevokeEdgeTokenRepoInput,
  RevokeEdgeTokenResult,
  RotateEdgeTokenRepoInput,
  RotateEdgeTokenResult,
} from './facility-admin.contracts';

export interface FacilityAdminRepositoryOptions {
  readonly prisma?: PrismaClient;
  readonly clock?: () => Date;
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

function toEdgeTokenSummary(
  row: {
    readonly id: string;
    readonly organizationId: string;
    readonly siteLocationId: string;
    readonly serviceUserId: string;
    readonly tokenHash: string;
    readonly label: string;
    readonly expiresAt: Date | null;
    readonly revokedAt: Date | null;
    readonly lastUsedAt: Date | null;
    readonly createdAt: Date;
    readonly updatedAt: Date;
    readonly siteLocation: {
      readonly siteCode: string;
      readonly fullQrBarcode: string;
    };
  },
  now: Date,
): FacilityEdgeTokenSummary {
  return {
    id: row.id.toLowerCase(),
    organizationId: row.organizationId.toLowerCase(),
    siteLocationId: row.siteLocationId.toLowerCase(),
    siteCode: row.siteLocation.siteCode,
    siteLocationName: row.siteLocation.fullQrBarcode,
    serviceUserId: row.serviceUserId.toLowerCase(),
    label: row.label,
    fingerprint: deriveEdgeTokenFingerprint(row.tokenHash),
    status: computeEdgeTokenStatus(row, now),
    lastUsedAt: row.lastUsedAt ? row.lastUsedAt.toISOString() : null,
    expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
    revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toAlertIncidentFeedItem(row: {
  readonly id: string;
  readonly organizationId: string;
  readonly alertRuleId: string;
  readonly deviceId: string;
  readonly storageLocationId: string;
  readonly idempotencyKey: string;
  readonly triggeredAt: Date;
  readonly peakValueMilli: number;
  readonly acknowledgedAt: Date | null;
  readonly acknowledgedByMembershipId: string | null;
  readonly acknowledgedByUserId: string | null;
  readonly resolvedAt: Date | null;
  readonly notes: string | null;
  readonly createdAt: Date;
  readonly alertRule: {
    readonly name: string;
    readonly metric: FacilityAlertMetric;
    readonly severity: FacilityAlertSeverity;
  };
  readonly device: {
    readonly displayName: string | null;
    readonly externalDeviceId: string;
  };
  readonly storageLocation: {
    readonly siteCode: string;
    readonly zoneCode: string;
    readonly fullQrBarcode: string;
  };
}): FacilityAlertIncidentFeedItem {
  return {
    id: row.id.toLowerCase(),
    organizationId: row.organizationId.toLowerCase(),
    alertRuleId: row.alertRuleId.toLowerCase(),
    alertRuleName: row.alertRule.name,
    metric: row.alertRule.metric,
    severity: row.alertRule.severity,
    deviceId: row.deviceId.toLowerCase(),
    deviceDisplayName: row.device.displayName ?? row.device.externalDeviceId,
    externalDeviceId: row.device.externalDeviceId,
    storageLocationId: row.storageLocationId.toLowerCase(),
    siteCode: row.storageLocation.siteCode,
    zoneCode: row.storageLocation.zoneCode,
    locationLabel: row.storageLocation.fullQrBarcode,
    idempotencyKey: row.idempotencyKey,
    triggeredAt: row.triggeredAt.toISOString(),
    peakValueMilli: row.peakValueMilli,
    acknowledgedAt: row.acknowledgedAt ? row.acknowledgedAt.toISOString() : null,
    acknowledgedByMembershipId: row.acknowledgedByMembershipId
      ? row.acknowledgedByMembershipId.toLowerCase()
      : null,
    acknowledgedByUserId: row.acknowledgedByUserId
      ? row.acknowledgedByUserId.toLowerCase()
      : null,
    resolvedAt: row.resolvedAt ? row.resolvedAt.toISOString() : null,
    notes: row.notes,
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * Prisma-backed FacilityAdminRepository executing strictly inside
 * `withTenantTransaction` as `erp_app_user` under PostgreSQL FORCE RLS.
 */
export function createPrismaFacilityAdminRepository(
  options: FacilityAdminRepositoryOptions = {},
): FacilityAdminRepository {
  const clock = options.clock ?? (() => new Date());

  return {
    async listEdgeTokensAndLocations(
      ctx: TenantExecutionContext,
    ): Promise<ListEdgeTokensAndLocationsResult> {
      const prismaClient = await resolveRuntimePrisma(options.prisma);
      const organizationId = ctx.organizationId.toLowerCase();
      const now = clock();

      return withTenantTransaction(prismaClient, ctx, async (tx) => {
        const [tokenRows, locationRows] = await Promise.all([
          tx.facilityEdgeToken.findMany({
            where: { organizationId },
            include: {
              siteLocation: {
                select: {
                  siteCode: true,
                  fullQrBarcode: true,
                },
              },
            },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          }),
          tx.storageLocation.findMany({
            where: {
              organizationId,
              locationOperationalStatus: {
                in: [
                  LocationOperationalStatus.ACTIVE,
                  LocationOperationalStatus.PROPOSED_INACTIVE,
                ],
              },
            },
            select: {
              id: true,
              siteCode: true,
              zoneCode: true,
              fullQrBarcode: true,
              locationOperationalStatus: true,
            },
            orderBy: [{ siteCode: 'asc' }, { zoneCode: 'asc' }],
          }),
        ]);

        const tokens: FacilityEdgeTokenSummary[] = tokenRows.map((row) =>
          toEdgeTokenSummary(row, now),
        );
        const siteLocations: FacilitySiteLocationOption[] = locationRows.map(
          (loc) => ({
            id: loc.id.toLowerCase(),
            siteCode: loc.siteCode,
            zoneCode: loc.zoneCode,
            label: loc.fullQrBarcode,
            locationOperationalStatus: loc.locationOperationalStatus,
          }),
        );

        return { tokens, siteLocations };
      });
    },

    async mintEdgeToken(
      ctx: TenantExecutionContext,
      input: MintEdgeTokenRepoInput,
    ): Promise<MintEdgeTokenResult> {
      const prismaClient = await resolveRuntimePrisma(options.prisma);
      const organizationId = ctx.organizationId.toLowerCase();
      const siteLocationId = input.siteLocationId.toLowerCase();
      const now = clock();

      if (input.expiresAt && input.expiresAt.getTime() <= now.getTime()) {
        throw new FacilityOsError(
          'FACILITY_VALIDATION_ERROR',
          'Token expiration timestamp must be in the future.',
        );
      }

      return withTenantTransaction(prismaClient, ctx, async (tx) => {
        const location = await tx.storageLocation.findFirst({
          where: {
            id: siteLocationId,
            organizationId,
            locationOperationalStatus: {
              in: [
                LocationOperationalStatus.ACTIVE,
                LocationOperationalStatus.PROPOSED_INACTIVE,
              ],
            },
          },
          select: {
            id: true,
            siteCode: true,
            fullQrBarcode: true,
          },
        });

        if (!location) {
          throw new FacilityOsError(
            'FACILITY_RESOURCE_NOT_FOUND',
            'Target StorageLocation was not found or is dormant in the active organization.',
          );
        }

        const serviceRows = await tx.$queryRaw<
          Array<{ readonly serviceUserId: string }>
        >`
          SELECT "facility"."ensure_org_edge_gateway_service_user"(
            ${input.serviceUserId ? input.serviceUserId.toLowerCase() : null}::uuid
          )::text AS "serviceUserId"
        `;
        const serviceUserId = serviceRows[0]?.serviceUserId?.toLowerCase();
        if (!serviceUserId) {
          throw new FacilityOsError(
            'FACILITY_VALIDATION_ERROR',
            'Unable to resolve EDGE_GATEWAY service user for the active organization.',
          );
        }

        const { rawToken, tokenHash } = generateEdgeToken();
        const tokenId = randomUUID();
        const auditId = randomUUID();

        const created = await tx.facilityEdgeToken.create({
          data: {
            id: tokenId,
            organizationId,
            siteLocationId,
            serviceUserId,
            tokenHash,
            label: input.label.trim(),
            expiresAt: input.expiresAt,
            revokedAt: null,
            lastUsedAt: null,
            createdAt: now,
            updatedAt: now,
          },
          include: {
            siteLocation: {
              select: {
                siteCode: true,
                fullQrBarcode: true,
              },
            },
          },
        });

        const summary = toEdgeTokenSummary(created, now);

        await tx.auditLog.create({
          data: {
            id: auditId,
            organizationId,
            actorUserId: ctx.userId.toLowerCase(),
            entityType: 'FacilityEdgeToken',
            entityId: summary.id,
            action: 'EDGE_TOKEN_MINTED',
            nextState: {
              tokenId: summary.id,
              siteLocationId: summary.siteLocationId,
              serviceUserId: summary.serviceUserId,
              label: summary.label,
              fingerprint: summary.fingerprint,
              expiresAt: summary.expiresAt,
            },
            createdAt: now,
          },
        });

        return {
          token: summary,
          rawToken,
          auditId,
        };
      });
    },

    async rotateEdgeToken(
      ctx: TenantExecutionContext,
      input: RotateEdgeTokenRepoInput,
    ): Promise<RotateEdgeTokenResult> {
      const prismaClient = await resolveRuntimePrisma(options.prisma);
      const organizationId = ctx.organizationId.toLowerCase();
      const targetTokenId = input.tokenId.toLowerCase();
      const now = clock();

      if (input.expiresAt && input.expiresAt.getTime() <= now.getTime()) {
        throw new FacilityOsError(
          'FACILITY_VALIDATION_ERROR',
          'Replacement token expiration timestamp must be in the future.',
        );
      }

      return withTenantTransaction(prismaClient, ctx, async (tx) => {
        const lockedRows = await tx.$queryRaw<
          Array<{
            readonly id: string;
            readonly siteLocationId: string;
            readonly serviceUserId: string;
            readonly label: string;
            readonly expiresAt: Date | null;
            readonly revokedAt: Date | null;
          }>
        >`
          SELECT
            "id"::text AS "id",
            "siteLocationId"::text AS "siteLocationId",
            "serviceUserId"::text AS "serviceUserId",
            "label",
            "expiresAt",
            "revokedAt"
          FROM "facility"."FacilityEdgeToken"
          WHERE "id" = ${targetTokenId}::uuid
            AND "organizationId" = ${organizationId}::uuid
          FOR UPDATE
        `;

        const existing = lockedRows[0];
        if (!existing) {
          throw new FacilityOsError(
            'FACILITY_RESOURCE_NOT_FOUND',
            'FacilityEdgeToken was not found in the active organization.',
          );
        }

        if (existing.revokedAt !== null) {
          throw new FacilityOsError(
            'EDGE_TOKEN_ALREADY_REVOKED',
            'Cannot rotate an already revoked FacilityEdgeToken.',
          );
        }

        const revokedRow = await tx.facilityEdgeToken.update({
          where: { id: targetTokenId },
          data: {
            revokedAt: now,
            updatedAt: now,
          },
          include: {
            siteLocation: {
              select: {
                siteCode: true,
                fullQrBarcode: true,
              },
            },
          },
        });

        const { rawToken, tokenHash } = generateEdgeToken();
        const newTokenId = randomUUID();
        const auditId = randomUUID();
        const nextLabel = input.label?.trim() || existing.label;
        const nextExpiresAt =
          input.expiresAt !== undefined
            ? input.expiresAt
            : existing.expiresAt !== null &&
                existing.expiresAt.getTime() <= now.getTime()
              ? null
              : existing.expiresAt;

        const createdRow = await tx.facilityEdgeToken.create({
          data: {
            id: newTokenId,
            organizationId,
            siteLocationId: existing.siteLocationId.toLowerCase(),
            serviceUserId: existing.serviceUserId.toLowerCase(),
            tokenHash,
            label: nextLabel,
            expiresAt: nextExpiresAt,
            revokedAt: null,
            lastUsedAt: null,
            createdAt: now,
            updatedAt: now,
          },
          include: {
            siteLocation: {
              select: {
                siteCode: true,
                fullQrBarcode: true,
              },
            },
          },
        });

        const revokedToken = toEdgeTokenSummary(revokedRow, now);
        const newToken = toEdgeTokenSummary(createdRow, now);

        await tx.auditLog.create({
          data: {
            id: auditId,
            organizationId,
            actorUserId: ctx.userId.toLowerCase(),
            entityType: 'FacilityEdgeToken',
            entityId: newToken.id,
            action: 'EDGE_TOKEN_ROTATED',
            previousState: {
              tokenId: revokedToken.id,
              fingerprint: revokedToken.fingerprint,
              revokedAt: revokedToken.revokedAt,
            },
            nextState: {
              tokenId: newToken.id,
              siteLocationId: newToken.siteLocationId,
              label: newToken.label,
              fingerprint: newToken.fingerprint,
              expiresAt: newToken.expiresAt,
            },
            createdAt: now,
          },
        });

        return {
          revokedToken,
          newToken,
          rawToken,
          auditId,
        };
      });
    },

    async revokeEdgeToken(
      ctx: TenantExecutionContext,
      input: RevokeEdgeTokenRepoInput,
    ): Promise<RevokeEdgeTokenResult> {
      const prismaClient = await resolveRuntimePrisma(options.prisma);
      const organizationId = ctx.organizationId.toLowerCase();
      const targetTokenId = input.tokenId.toLowerCase();
      const now = clock();

      return withTenantTransaction(prismaClient, ctx, async (tx) => {
        const lockedRows = await tx.$queryRaw<
          Array<{
            readonly id: string;
            readonly revokedAt: Date | null;
          }>
        >`
          SELECT
            "id"::text AS "id",
            "revokedAt"
          FROM "facility"."FacilityEdgeToken"
          WHERE "id" = ${targetTokenId}::uuid
            AND "organizationId" = ${organizationId}::uuid
          FOR UPDATE
        `;

        const existing = lockedRows[0];
        if (!existing) {
          throw new FacilityOsError(
            'FACILITY_RESOURCE_NOT_FOUND',
            'FacilityEdgeToken was not found in the active organization.',
          );
        }

        if (existing.revokedAt !== null) {
          const currentRow = await tx.facilityEdgeToken.findUniqueOrThrow({
            where: { id: targetTokenId },
            include: {
              siteLocation: {
                select: {
                  siteCode: true,
                  fullQrBarcode: true,
                },
              },
            },
          });

          return {
            changed: false,
            token: toEdgeTokenSummary(currentRow, now),
            auditId: null,
          };
        }

        const updatedRow = await tx.facilityEdgeToken.update({
          where: { id: targetTokenId },
          data: {
            revokedAt: now,
            updatedAt: now,
          },
          include: {
            siteLocation: {
              select: {
                siteCode: true,
                fullQrBarcode: true,
              },
            },
          },
        });

        const summary = toEdgeTokenSummary(updatedRow, now);
        const auditId = randomUUID();

        await tx.auditLog.create({
          data: {
            id: auditId,
            organizationId,
            actorUserId: ctx.userId.toLowerCase(),
            entityType: 'FacilityEdgeToken',
            entityId: summary.id,
            action: 'EDGE_TOKEN_REVOKED',
            previousState: {
              revokedAt: null,
            },
            nextState: {
              revokedAt: summary.revokedAt,
              fingerprint: summary.fingerprint,
              reason: input.reason?.trim() || null,
            },
            createdAt: now,
          },
        });

        return {
          changed: true,
          token: summary,
          auditId,
        };
      });
    },

    async listAlertIncidents(
      ctx: TenantExecutionContext,
      query: {
        readonly status: AlertIncidentFeedFilter;
        readonly limit: number;
      },
    ): Promise<readonly FacilityAlertIncidentFeedItem[]> {
      const prismaClient = await resolveRuntimePrisma(options.prisma);
      const organizationId = ctx.organizationId.toLowerCase();

      const statusWhere =
        query.status === 'unacknowledged'
          ? { acknowledgedAt: null }
          : query.status === 'acknowledged'
            ? { acknowledgedAt: { not: null } }
            : query.status === 'resolved'
              ? { resolvedAt: { not: null } }
              : {};

      return withTenantTransaction(prismaClient, ctx, async (tx) => {
        const rows = await tx.facilityAlertIncident.findMany({
          where: {
            organizationId,
            ...statusWhere,
          },
          include: {
            alertRule: {
              select: {
                name: true,
                metric: true,
                severity: true,
              },
            },
            device: {
              select: {
                displayName: true,
                externalDeviceId: true,
              },
            },
            storageLocation: {
              select: {
                siteCode: true,
                zoneCode: true,
                fullQrBarcode: true,
              },
            },
          },
          orderBy: [{ triggeredAt: 'desc' }, { id: 'desc' }],
          take: query.limit,
        });

        return rows.map(toAlertIncidentFeedItem);
      });
    },

    async acknowledgeAlertIncident(
      ctx: TenantExecutionContext,
      input: AcknowledgeAlertIncidentRepoInput,
    ): Promise<AcknowledgeAlertIncidentResult> {
      const prismaClient = await resolveRuntimePrisma(options.prisma);
      const organizationId = ctx.organizationId.toLowerCase();
      const actorUserId = ctx.userId.toLowerCase();
      const incidentId = input.incidentId.toLowerCase();
      const now = clock();

      return withTenantTransaction(prismaClient, ctx, async (tx) => {
        const membership = await tx.organizationMembership.findFirst({
          where: {
            organizationId,
            userId: actorUserId,
            isActive: true,
          },
          select: { id: true },
        });

        if (!membership) {
          throw new AuthError(
            'MEMBERSHIP_REVOKED_OR_INACTIVE',
            'Active organization membership is required to acknowledge facility alert incidents.',
          );
        }

        const lockedRows = await tx.$queryRaw<
          Array<{
            readonly id: string;
            readonly acknowledgedAt: Date | null;
          }>
        >`
          SELECT
            "id"::text AS "id",
            "acknowledgedAt"
          FROM "facility"."FacilityAlertIncident"
          WHERE "id" = ${incidentId}::uuid
            AND "organizationId" = ${organizationId}::uuid
          FOR UPDATE
        `;

        const existing = lockedRows[0];
        if (!existing) {
          throw new FacilityOsError(
            'FACILITY_RESOURCE_NOT_FOUND',
            'FacilityAlertIncident was not found in the active organization.',
          );
        }

        if (existing.acknowledgedAt !== null) {
          const currentRow = await tx.facilityAlertIncident.findUniqueOrThrow({
            where: { id: incidentId },
            include: {
              alertRule: {
                select: {
                  name: true,
                  metric: true,
                  severity: true,
                },
              },
              device: {
                select: {
                  displayName: true,
                  externalDeviceId: true,
                },
              },
              storageLocation: {
                select: {
                  siteCode: true,
                  zoneCode: true,
                  fullQrBarcode: true,
                },
              },
            },
          });

          return {
            changed: false,
            incident: toAlertIncidentFeedItem(currentRow),
            auditId: null,
          };
        }

        const trimmedNotes = input.notes?.trim();
        const updatedRow = await tx.facilityAlertIncident.update({
          where: { id: incidentId },
          data: {
            acknowledgedAt: now,
            acknowledgedByMembershipId: membership.id.toLowerCase(),
            acknowledgedByUserId: actorUserId,
            ...(trimmedNotes ? { notes: trimmedNotes } : {}),
          },
          include: {
            alertRule: {
              select: {
                name: true,
                metric: true,
                severity: true,
              },
            },
            device: {
              select: {
                displayName: true,
                externalDeviceId: true,
              },
            },
            storageLocation: {
              select: {
                siteCode: true,
                zoneCode: true,
                fullQrBarcode: true,
              },
            },
          },
        });

        const incident = toAlertIncidentFeedItem(updatedRow);
        const auditId = randomUUID();

        await tx.auditLog.create({
          data: {
            id: auditId,
            organizationId,
            actorUserId,
            entityType: 'FacilityAlertIncident',
            entityId: incident.id,
            action: 'FACILITY_ALERT_ACKNOWLEDGED',
            previousState: {
              acknowledgedAt: null,
              acknowledgedByMembershipId: null,
              acknowledgedByUserId: null,
            },
            nextState: {
              acknowledgedAt: incident.acknowledgedAt,
              acknowledgedByMembershipId: incident.acknowledgedByMembershipId,
              acknowledgedByUserId: incident.acknowledgedByUserId,
              notes: incident.notes,
            },
            createdAt: now,
          },
        });

        return {
          changed: true,
          incident,
          auditId,
        };
      });
    },
  };
}
