import type {
  CannabisLotStage,
  CannabisPathogenStatus,
  LocationOperationalStatus,
  OrganizationType,
  Prisma,
  PrismaClient,
} from '@prisma/client';
import type { TenantExecutionContext } from '@/infrastructure/db/tenant-transaction';
import { withTenantTransaction } from '@/infrastructure/db/tenant-transaction';
import { translateTenantContextError } from '@/modules/shared-ops/auth';
import { LocationZoningService } from '@/modules/shared-ops/locations-qr/location-zoning.service';
import { QrTagSheetAndZplGenerator } from '@/modules/shared-ops/locations-qr/qr-tag-sheet-and-zpl.generator';
import { PropagateClonesUseCase } from './propagate-clones.use-case';
import {
  ACTIVE_CANOPY_CULTIVATION_STAGES,
  type CannabisStrainSummary,
  type LockedCannabisLotRecord,
  type LockedPropagationStorageLocation,
  parsePropagationReceiptNextState,
  type PersistCanonicalPropagationEventInput,
  type PersistCannabisLotInput,
  type PersistCannabisStrainInput,
  type PersistLotCustodyEventInput,
  type PersistPropagationAuditLogInput,
  PropagationError,
  type PropagationLocationSummary,
  type PropagationRepository,
  type PropagationTx,
  type StoredPropagationCommandReceipt,
} from './propagation.contracts';

function organizationAdvisoryLockKeys(organizationId: string): [number, number] {
  const hex = organizationId.replace(/-/g, '').toLowerCase();
  const key1 = Number.parseInt(hex.slice(0, 8), 16) | 0;
  const key2 = Number.parseInt(hex.slice(8, 16), 16) | 0;
  return [key1, key2];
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

function isUniqueConstraintError(
  error: unknown,
  fieldOrConstraintTokens: readonly string[],
): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const errObj = error as { code?: unknown; meta?: unknown; message?: unknown };
  if (errObj.code !== 'P2002' && errObj.code !== '23505') {
    const msg = typeof errObj.message === 'string' ? errObj.message : '';
    if (!msg.includes('23505') && !msg.includes('Unique constraint')) {
      return false;
    }
  }
  const target =
    errObj.meta && typeof errObj.meta === 'object'
      ? JSON.stringify((errObj.meta as { target?: unknown }).target ?? '')
      : '';
  const msg = typeof errObj.message === 'string' ? errObj.message : '';
  const haystack = `${target} ${msg}`.toLowerCase();
  return fieldOrConstraintTokens.some((token) =>
    haystack.includes(token.toLowerCase()),
  );
}

const LOT_RELATIONS_INCLUDE = {
  strain: {
    select: {
      name: true,
    },
  },
  parentMotherLot: {
    select: {
      lotBarcode: true,
    },
  },
  storageLocation: {
    select: {
      fullQrBarcode: true,
    },
  },
} as const;

type PrismaLotWithRelations = Prisma.CannabisLotGetPayload<{
  include: typeof LOT_RELATIONS_INCLUDE;
}>;

function mapPrismaLotToLockedRecord(
  row: PrismaLotWithRelations,
): LockedCannabisLotRecord {
  return {
    id: row.id.toLowerCase(),
    organizationId: row.organizationId.toLowerCase(),
    lotBarcode: row.lotBarcode,
    strainId: row.strainId.toLowerCase(),
    strainName: row.strain.name,
    parentMotherLotId: row.parentMotherLotId
      ? row.parentMotherLotId.toLowerCase()
      : null,
    parentMotherLotBarcode: row.parentMotherLot?.lotBarcode ?? null,
    lotStage: row.lotStage,
    pathogenStatus: row.pathogenStatus,
    pathogenTestedAt: row.pathogenTestedAt,
    trackingUnit: row.trackingUnit,
    discreteUnits: row.discreteUnits,
    canopyAreaSqCm: row.canopyAreaSqCm,
    roomCode: row.roomCode,
    storageLocationId: row.storageLocationId
      ? row.storageLocationId.toLowerCase()
      : null,
    locationBarcode: row.storageLocation?.fullQrBarcode ?? null,
    complianceHold: row.complianceHold,
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapPrismaStrainToSummary(row: {
  id: string;
  organizationId: string;
  name: string;
  lineage: string | null;
  targetThcPct: Prisma.Decimal | null;
  targetTerpeneProfile: string | null;
  createdAt: Date;
}): CannabisStrainSummary {
  return {
    id: row.id.toLowerCase(),
    organizationId: row.organizationId.toLowerCase(),
    name: row.name,
    lineage: row.lineage,
    targetThcPct:
      row.targetThcPct !== null ? row.targetThcPct.toString() : null,
    targetTerpeneProfile: row.targetTerpeneProfile,
    createdAt: row.createdAt.toISOString(),
  };
}

interface RawLockedStorageLocationRow {
  id: string;
  organizationId: string;
  allowedOrgType: OrganizationType;
  locationOperationalStatus: LocationOperationalStatus;
  allowsWholeVehicleDismantling: boolean;
  maxActiveAssetCapacity: number | null;
  siteCode: string;
  zoneCode: string;
  containerCode: string;
  rackCode: string;
  shelfCode: string;
  binCode: string;
  fullQrBarcode: string;
}

/**
 * Production `PropagationRepository` backed strictly by `withTenantTransaction`
 * (`FORCE ROW LEVEL SECURITY` as `erp_app_user`) with organization advisory locks
 * and parameterized `tx.$queryRaw` row locks.
 */
export function createPrismaPropagationRepository(options?: {
  readonly prisma?: PrismaClient;
}): PropagationRepository {
  const explicitPrisma = options?.prisma;

  return {
    async withTenantTransaction<T>(
      ctx: TenantExecutionContext,
      fn: (tx: PropagationTx) => Promise<T>,
    ): Promise<T> {
      const prismaClient = await resolveRuntimePrisma(explicitPrisma);

      try {
        return await withTenantTransaction(prismaClient, ctx, async (tx) => {
          const txAdapter: PropagationTx = {
            async acquireOrganizationLock(organizationId: string): Promise<void> {
              const [k1, k2] = organizationAdvisoryLockKeys(organizationId);
              await tx.$queryRaw<Array<{ locked: string }>>`
                SELECT pg_advisory_xact_lock(${k1}::int, ${k2}::int)::text AS "locked"
              `;
            },

            async readOrganizationRecord(organizationId: string) {
              const org = await tx.organization.findUnique({
                where: { id: organizationId },
                select: {
                  id: true,
                  name: true,
                  policyConfigJson: true,
                },
              });
              if (!org) {
                return null;
              }
              return {
                organizationId: org.id.toLowerCase(),
                name: org.name,
                policyConfigJson: org.policyConfigJson,
              };
            },

            async findCommandReceipt(
              organizationId: string,
              receiptAuditId: string,
            ): Promise<StoredPropagationCommandReceipt | null> {
              const audit = await tx.auditLog.findFirst({
                where: {
                  organizationId,
                  id: receiptAuditId,
                },
                select: {
                  id: true,
                  nextState: true,
                },
              });
              if (!audit) {
                return null;
              }
              return parsePropagationReceiptNextState(
                audit.id,
                audit.nextState,
              );
            },

            async findCustodyEventByIdempotencyKey(
              organizationId: string,
              idempotencyKey: string,
            ): Promise<{ readonly id: string } | null> {
              const existing = await tx.custodyEvent.findFirst({
                where: {
                  organizationId,
                  idempotencyKey,
                },
                select: { id: true },
              });
              return existing ? { id: existing.id.toLowerCase() } : null;
            },

            async findCanonicalEventByIdempotencyKey(
              organizationId: string,
              idempotencyKey: string,
            ): Promise<{ readonly id: string } | null> {
              const existing = await tx.canonicalInventoryEvent.findFirst({
                where: {
                  organizationId,
                  idempotencyKey,
                },
                select: { id: true },
              });
              return existing ? { id: existing.id.toLowerCase() } : null;
            },

            async findStrainById(
              organizationId: string,
              strainId: string,
            ): Promise<CannabisStrainSummary | null> {
              const row = await tx.cannabisStrain.findFirst({
                where: {
                  organizationId,
                  id: strainId,
                },
              });
              return row ? mapPrismaStrainToSummary(row) : null;
            },

            async findStrainByName(
              organizationId: string,
              name: string,
            ): Promise<CannabisStrainSummary | null> {
              const row = await tx.cannabisStrain.findFirst({
                where: {
                  organizationId,
                  name: {
                    equals: name.trim(),
                    mode: 'insensitive',
                  },
                },
              });
              return row ? mapPrismaStrainToSummary(row) : null;
            },

            async listStrains(
              organizationId: string,
            ): Promise<readonly CannabisStrainSummary[]> {
              const rows = await tx.cannabisStrain.findMany({
                where: { organizationId },
                orderBy: [{ name: 'asc' }],
              });
              return rows.map(mapPrismaStrainToSummary);
            },

            async listCannabisLots(
              organizationId: string,
            ): Promise<readonly LockedCannabisLotRecord[]> {
              const rows = await tx.cannabisLot.findMany({
                where: { organizationId },
                include: LOT_RELATIONS_INCLUDE,
                orderBy: [{ createdAt: 'desc' }],
              });
              return rows.map(mapPrismaLotToLockedRecord);
            },

            async listActiveCultivationLotsForUpdate(
              organizationId: string,
            ): Promise<readonly LockedCannabisLotRecord[]> {
              const stageList: CannabisLotStage[] = [
                ...ACTIVE_CANOPY_CULTIVATION_STAGES,
              ];
              const lockedIds = await tx.$queryRaw<Array<{ id: string }>>`
                SELECT l."id"::text AS "id"
                FROM "cannabis"."CannabisLot" l
                WHERE l."organizationId" = ${organizationId}::uuid
                  AND l."lotStage"::text = ANY(${stageList}::text[])
                  AND l."discreteUnits" > 0
                ORDER BY l."createdAt" ASC
                FOR UPDATE
              `;
              if (lockedIds.length === 0) {
                return [];
              }
              const rows = await tx.cannabisLot.findMany({
                where: {
                  organizationId,
                  id: { in: lockedIds.map((r) => r.id) },
                },
                include: LOT_RELATIONS_INCLUDE,
                orderBy: [{ createdAt: 'asc' }],
              });
              return rows.map(mapPrismaLotToLockedRecord);
            },

            async listCannabisLocations(
              organizationId: string,
            ): Promise<readonly PropagationLocationSummary[]> {
              const rows = await tx.storageLocation.findMany({
                where: {
                  organizationId,
                  allowedOrgType: 'CANNABIS_NURSERY_AND_PROCESSING',
                },
                orderBy: [{ fullQrBarcode: 'asc' }],
              });
              return rows.map((row) => ({
                id: row.id.toLowerCase(),
                organizationId: row.organizationId.toLowerCase(),
                fullQrBarcode: row.fullQrBarcode,
                siteCode: row.siteCode,
                zoneCode: row.zoneCode,
                containerCode: row.containerCode,
                rackCode: row.rackCode,
                shelfCode: row.shelfCode,
                binCode: row.binCode,
                allowedOrgType: row.allowedOrgType,
                locationOperationalStatus: row.locationOperationalStatus,
              }));
            },

            async findStorageLocationForUpdate(
              organizationId: string,
              lookup: {
                readonly storageLocationId?: string;
                readonly locationBarcode?: string;
              },
            ): Promise<LockedPropagationStorageLocation | null> {
              let rows: RawLockedStorageLocationRow[];
              if (lookup.storageLocationId) {
                rows = await tx.$queryRaw<RawLockedStorageLocationRow[]>`
                  SELECT
                    sl."id"::text AS "id",
                    sl."organizationId"::text AS "organizationId",
                    sl."allowedOrgType"::text AS "allowedOrgType",
                    sl."locationOperationalStatus"::text AS "locationOperationalStatus",
                    sl."allowsWholeVehicleDismantling" AS "allowsWholeVehicleDismantling",
                    sl."maxActiveAssetCapacity" AS "maxActiveAssetCapacity",
                    sl."siteCode" AS "siteCode",
                    sl."zoneCode" AS "zoneCode",
                    sl."containerCode" AS "containerCode",
                    sl."rackCode" AS "rackCode",
                    sl."shelfCode" AS "shelfCode",
                    sl."binCode" AS "binCode",
                    sl."fullQrBarcode" AS "fullQrBarcode"
                  FROM "shared"."StorageLocation" sl
                  WHERE sl."organizationId" = ${organizationId}::uuid
                    AND sl."id" = ${lookup.storageLocationId}::uuid
                  FOR UPDATE
                `;
              } else if (lookup.locationBarcode) {
                rows = await tx.$queryRaw<RawLockedStorageLocationRow[]>`
                  SELECT
                    sl."id"::text AS "id",
                    sl."organizationId"::text AS "organizationId",
                    sl."allowedOrgType"::text AS "allowedOrgType",
                    sl."locationOperationalStatus"::text AS "locationOperationalStatus",
                    sl."allowsWholeVehicleDismantling" AS "allowsWholeVehicleDismantling",
                    sl."maxActiveAssetCapacity" AS "maxActiveAssetCapacity",
                    sl."siteCode" AS "siteCode",
                    sl."zoneCode" AS "zoneCode",
                    sl."containerCode" AS "containerCode",
                    sl."rackCode" AS "rackCode",
                    sl."shelfCode" AS "shelfCode",
                    sl."binCode" AS "binCode",
                    sl."fullQrBarcode" AS "fullQrBarcode"
                  FROM "shared"."StorageLocation" sl
                  WHERE sl."organizationId" = ${organizationId}::uuid
                    AND UPPER(sl."fullQrBarcode") = ${lookup.locationBarcode.toUpperCase()}
                  FOR UPDATE
                `;
              } else {
                return null;
              }

              const row = rows[0];
              if (!row) {
                return null;
              }
              return {
                id: row.id.toLowerCase(),
                organizationId: row.organizationId.toLowerCase(),
                allowedOrgType: row.allowedOrgType,
                locationOperationalStatus: row.locationOperationalStatus,
                allowsWholeVehicleDismantling:
                  row.allowsWholeVehicleDismantling,
                maxActiveAssetCapacity: row.maxActiveAssetCapacity,
                siteCode: row.siteCode,
                zoneCode: row.zoneCode,
                containerCode: row.containerCode,
                rackCode: row.rackCode,
                shelfCode: row.shelfCode,
                binCode: row.binCode,
                fullQrBarcode: row.fullQrBarcode,
              };
            },

            async findCannabisLotById(
              organizationId: string,
              lotId: string,
            ): Promise<LockedCannabisLotRecord | null> {
              const row = await tx.cannabisLot.findFirst({
                where: {
                  organizationId,
                  id: lotId,
                },
                include: LOT_RELATIONS_INCLUDE,
              });
              return row ? mapPrismaLotToLockedRecord(row) : null;
            },

            async findCannabisLotForUpdate(
              organizationId: string,
              lookup: {
                readonly lotId?: string;
                readonly lotBarcode?: string;
              },
            ): Promise<LockedCannabisLotRecord | null> {
              let lockedRows: Array<{ id: string }>;
              if (lookup.lotId) {
                lockedRows = await tx.$queryRaw<Array<{ id: string }>>`
                  SELECT l."id"::text AS "id"
                  FROM "cannabis"."CannabisLot" l
                  WHERE l."organizationId" = ${organizationId}::uuid
                    AND l."id" = ${lookup.lotId}::uuid
                  FOR UPDATE
                `;
              } else if (lookup.lotBarcode) {
                lockedRows = await tx.$queryRaw<Array<{ id: string }>>`
                  SELECT l."id"::text AS "id"
                  FROM "cannabis"."CannabisLot" l
                  WHERE l."organizationId" = ${organizationId}::uuid
                    AND UPPER(l."lotBarcode") = ${lookup.lotBarcode.toUpperCase()}
                  FOR UPDATE
                `;
              } else {
                return null;
              }

              const match = lockedRows[0];
              if (!match) {
                return null;
              }

              const row = await tx.cannabisLot.findFirst({
                where: {
                  organizationId,
                  id: match.id,
                },
                include: LOT_RELATIONS_INCLUDE,
              });
              return row ? mapPrismaLotToLockedRecord(row) : null;
            },

            async createStrain(
              input: PersistCannabisStrainInput,
            ): Promise<CannabisStrainSummary> {
              try {
                const created = await tx.cannabisStrain.create({
                  data: {
                    id: input.id,
                    organizationId: input.organizationId,
                    name: input.name,
                    lineage: input.lineage,
                    targetThcPct: input.targetThcPct,
                    targetTerpeneProfile: input.targetTerpeneProfile,
                  },
                });
                return mapPrismaStrainToSummary(created);
              } catch (err) {
                if (
                  isUniqueConstraintError(err, [
                    'name',
                    'CannabisStrain_organizationId_name_key',
                  ])
                ) {
                  throw new PropagationError(
                    'STRAIN_NAME_CONFLICT',
                    `CannabisStrain "${input.name}" already exists in this organization.`,
                  );
                }
                throw err;
              }
            },

            async createLot(
              input: PersistCannabisLotInput,
            ): Promise<LockedCannabisLotRecord> {
              try {
                const created = await tx.cannabisLot.create({
                  data: {
                    id: input.id,
                    organizationId: input.organizationId,
                    lotBarcode: input.lotBarcode,
                    strainId: input.strainId,
                    parentMotherLotId: input.parentMotherLotId,
                    lotStage: input.lotStage,
                    pathogenStatus: input.pathogenStatus,
                    pathogenTestedAt: input.pathogenTestedAt,
                    canopyAreaSqCm: input.canopyAreaSqCm,
                    roomCode: input.roomCode,
                    trackingUnit: input.trackingUnit,
                    discreteUnits: input.discreteUnits,
                    netMassTenthGrams: 0n,
                    flowerMassTenthGrams: 0n,
                    nonFlowerMassTenthGrams: 0n,
                    isGrownOnSite: true,
                    storageLocationId: input.storageLocationId,
                    complianceHold: input.complianceHold,
                    version: 1,
                  },
                  include: LOT_RELATIONS_INCLUDE,
                });
                return mapPrismaLotToLockedRecord(created);
              } catch (err) {
                if (
                  isUniqueConstraintError(err, [
                    'lotBarcode',
                    'CannabisLot_lotBarcode_key',
                  ])
                ) {
                  throw new PropagationError(
                    'LOT_BARCODE_CONFLICT',
                    `CannabisLot barcode "${input.lotBarcode}" is already assigned.`,
                  );
                }
                throw err;
              }
            },

            async updateLotPathogenStatus(input: {
              readonly organizationId: string;
              readonly lotId: string;
              readonly pathogenStatus: CannabisPathogenStatus;
              readonly pathogenTestedAt: Date | null;
              readonly complianceHold: boolean;
              readonly expectedVersion: number;
            }): Promise<LockedCannabisLotRecord> {
              const updated = await tx.cannabisLot.updateMany({
                where: {
                  organizationId: input.organizationId,
                  id: input.lotId,
                  version: input.expectedVersion,
                },
                data: {
                  pathogenStatus: input.pathogenStatus,
                  pathogenTestedAt: input.pathogenTestedAt,
                  complianceHold: input.complianceHold,
                  version: { increment: 1 },
                },
              });

              if (updated.count !== 1) {
                throw new PropagationError(
                  'CONCURRENCY_CONFLICT',
                  `Concurrent update detected on CannabisLot "${input.lotId}".`,
                );
              }

              const row = await tx.cannabisLot.findFirst({
                where: {
                  organizationId: input.organizationId,
                  id: input.lotId,
                },
                include: LOT_RELATIONS_INCLUDE,
              });
              if (!row) {
                throw new PropagationError(
                  'PROPAGATION_INTEGRITY_ERROR',
                  `Updated CannabisLot "${input.lotId}" could not be reloaded.`,
                );
              }
              return mapPrismaLotToLockedRecord(row);
            },

            async updateLotLocationAndCanopy(input: {
              readonly organizationId: string;
              readonly lotId: string;
              readonly storageLocationId: string;
              readonly roomCode: string | null;
              readonly canopyAreaSqCm: number | null;
              readonly expectedVersion: number;
            }): Promise<LockedCannabisLotRecord> {
              const updated = await tx.cannabisLot.updateMany({
                where: {
                  organizationId: input.organizationId,
                  id: input.lotId,
                  version: input.expectedVersion,
                },
                data: {
                  storageLocationId: input.storageLocationId,
                  roomCode: input.roomCode,
                  canopyAreaSqCm: input.canopyAreaSqCm,
                  version: { increment: 1 },
                },
              });

              if (updated.count !== 1) {
                throw new PropagationError(
                  'CONCURRENCY_CONFLICT',
                  `Concurrent update detected on CannabisLot "${input.lotId}".`,
                );
              }

              const row = await tx.cannabisLot.findFirst({
                where: {
                  organizationId: input.organizationId,
                  id: input.lotId,
                },
                include: LOT_RELATIONS_INCLUDE,
              });
              if (!row) {
                throw new PropagationError(
                  'PROPAGATION_INTEGRITY_ERROR',
                  `Updated CannabisLot "${input.lotId}" could not be reloaded.`,
                );
              }
              return mapPrismaLotToLockedRecord(row);
            },

            async createCustodyEvent(
              input: PersistLotCustodyEventInput,
            ): Promise<{ readonly id: string }> {
              try {
                const created = await tx.custodyEvent.create({
                  data: {
                    id: input.id,
                    organizationId: input.organizationId,
                    partId: null,
                    vehicleId: null,
                    cannabisLotId: input.cannabisLotId,
                    actorUserId: input.actorUserId,
                    idempotencyKey: input.idempotencyKey,
                    fromLocationBarcode: input.fromLocationBarcode,
                    toLocationBarcode: input.toLocationBarcode,
                    expectedVersion: input.expectedVersion,
                    hasConflict: false,
                    complianceWarnings: [...input.complianceWarnings],
                    deviceTimestamp: input.deviceTimestamp,
                  },
                  select: { id: true },
                });
                return { id: created.id.toLowerCase() };
              } catch (err) {
                if (
                  isUniqueConstraintError(err, [
                    'idempotencyKey',
                    'CustodyEvent_organizationId_idempotencyKey_key',
                  ])
                ) {
                  throw new PropagationError(
                    'IDEMPOTENCY_KEY_REUSED',
                    'CustodyEvent idempotencyKey already exists.',
                  );
                }
                throw err;
              }
            },

            async createCanonicalInventoryEvent(
              input: PersistCanonicalPropagationEventInput,
            ): Promise<{ readonly id: string }> {
              try {
                const created = await tx.canonicalInventoryEvent.create({
                  data: {
                    id: input.id,
                    organizationId: input.organizationId,
                    cannabisLotId: input.cannabisLotId,
                    productionRunId: null,
                    destructionLogId: null,
                    eventType: input.eventType,
                    ctlsReportingCategory: input.ctlsReportingCategory,
                    netMassTenthGrams: input.netMassTenthGrams,
                    flowerMassTenthGrams: input.flowerMassTenthGrams,
                    nonFlowerMassTenthGrams: input.nonFlowerMassTenthGrams,
                    discreteUnits: input.discreteUnits,
                    totalThcMg: input.totalThcMg,
                    reversesCanonicalEventId: null,
                    reasonNote: input.reasonNote,
                    recordedByUserId: input.recordedByUserId,
                    idempotencyKey: input.idempotencyKey,
                    occurredAt: input.occurredAt,
                  },
                  select: { id: true },
                });
                return { id: created.id.toLowerCase() };
              } catch (err) {
                if (
                  isUniqueConstraintError(err, [
                    'idempotencyKey',
                    'CanonicalInventoryEvent_idempotencyKey_key',
                  ])
                ) {
                  throw new PropagationError(
                    'IDEMPOTENCY_KEY_REUSED',
                    'CanonicalInventoryEvent idempotencyKey already exists.',
                  );
                }
                throw err;
              }
            },

            async createAuditLog(
              input: PersistPropagationAuditLogInput,
            ): Promise<{ readonly id: string }> {
              try {
                const created = await tx.auditLog.create({
                  data: {
                    id: input.id,
                    organizationId: input.organizationId,
                    actorUserId: input.actorUserId,
                    entityType: input.entityType,
                    entityId: input.entityId,
                    action: input.action,
                    previousState:
                      (input.previousState as Prisma.InputJsonValue | null) ??
                      undefined,
                    nextState: input.nextState as Prisma.InputJsonValue,
                  },
                  select: { id: true },
                });
                return { id: created.id.toLowerCase() };
              } catch (err) {
                if (isUniqueConstraintError(err, ['AuditLog_pkey', 'id'])) {
                  throw new PropagationError(
                    'IDEMPOTENCY_KEY_REUSED',
                    'AuditLog idempotency receipt already exists.',
                  );
                }
                throw err;
              }
            },
          };

          return fn(txAdapter);
        });
      } catch (error) {
        translateTenantContextError(error);
      }
    },
  };
}

/**
 * Production composition root for FR-CAN-01 nursery propagation.
 */
export function createProductionPropagationUseCase(options?: {
  readonly prisma?: PrismaClient;
}): PropagateClonesUseCase {
  return new PropagateClonesUseCase({
    repository: createPrismaPropagationRepository(options),
    zoningService: new LocationZoningService(),
    labelTagPort: new QrTagSheetAndZplGenerator(),
  });
}
