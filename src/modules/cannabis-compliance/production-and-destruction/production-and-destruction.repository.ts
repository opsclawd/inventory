import { createHash } from 'node:crypto';
import type {
  CannabisDestructionStream,
  CannabisProductionRunStatus,
  CannabisRunType,
  LocationOperationalStatus,
  OrganizationType,
  Prisma,
  PrismaClient,
} from '@prisma/client';
import { DomainRuleError } from '@/core/domain';
import type { CtlsReportingClass } from '@/core/domain/cannabis';
import type { IStoragePort } from '@/core/ports/storage.port';
import {
  type TenantExecutionContext,
  withTenantTransaction,
} from '@/infrastructure/db/tenant-transaction';
import { translateTenantContextError } from '@/modules/shared-ops/auth';
import { LocationZoningService } from '@/modules/shared-ops/locations-qr/location-zoning.service';
import {
  createLazyStorageService,
  createPrismaStorageSecurityRepository,
} from '@/modules/shared-ops/storage';
import { DestructionUseCase } from './destruction.use-case';
import {
  type ActiveMemberInfo,
  type CannabisDestructionLogRecord,
  type CanonicalEventRecord,
  type LockedProductionLotRecord,
  type LockedProductionStorageLocation,
  parseIssue24ReceiptNextState,
  PRODUCTION_AND_DESTRUCTION_AUDIT_ACTIONS,
  ProductionAndDestructionError,
  type ProductionAndDestructionRepository,
  type ProductionAndDestructionTx,
  type ProductionLocationSummary,
  type ProductionRunRecord,
  type ProductionStrainSummary,
  type StoredIssue24CommandReceipt,
} from './production-and-destruction.contracts';
import { ProductionRunUseCase } from './production-run.use-case';

function finalizationAdvisoryLockKeys(organizationId: string): [number, number] {
  const digest = createHash('sha256')
    .update(`ISSUE24_FINALIZATION:${organizationId.toLowerCase()}`)
    .digest();
  const key1 = digest.readInt32BE(0);
  const key2 = digest.readInt32BE(4);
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

function getErrorHaystack(error: unknown): {
  readonly code: string;
  readonly message: string;
  readonly metaTarget: string;
} {
  if (!error || typeof error !== 'object') {
    return { code: '', message: '', metaTarget: '' };
  }
  const obj = error as {
    code?: unknown;
    message?: unknown;
    meta?: unknown;
  };
  const code = typeof obj.code === 'string' ? obj.code : '';
  const message = typeof obj.message === 'string' ? obj.message : '';
  const metaTarget =
    obj.meta && typeof obj.meta === 'object'
      ? JSON.stringify(obj.meta)
      : '';
  return { code, message, metaTarget };
}

function isUniqueConstraintError(
  error: unknown,
  tokens: readonly string[],
): boolean {
  const { code, message, metaTarget } = getErrorHaystack(error);
  if (
    code !== 'P2002' &&
    code !== '23505' &&
    !message.includes('23505') &&
    !message.toLowerCase().includes('unique constraint')
  ) {
    return false;
  }
  const haystack = `${metaTarget} ${message}`.toLowerCase();
  return tokens.some((t) => haystack.includes(t.toLowerCase()));
}

function translatePostgresConstraintOrTriggerError(error: unknown): never {
  const { message } = getErrorHaystack(error);
  const lower = message.toLowerCase();

  if (
    lower.includes('in terminal status') ||
    lower.includes('is immutable') ||
    lower.includes('cannot insert, update, or delete child rows on')
  ) {
    throw new DomainRuleError(
      'PRODUCTION_RUN_IMMUTABLE',
      'ProductionRun is in a terminal status or immutable and cannot be modified.',
    );
  }
  if (lower.includes('at least one productionruninput row is required')) {
    throw new DomainRuleError(
      'PRODUCTION_RUN_INPUTS_REQUIRED',
      'ProductionRun requires at least one input lot before finalization.',
    );
  }
  if (lower.includes('at least one productionrunoutput row is required')) {
    throw new DomainRuleError(
      'PRODUCTION_RUN_OUTPUTS_REQUIRED',
      'ProductionRun requires at least one output lot before finalization.',
    );
  }
  if (lower.includes('cannabis_run_input_positive_quantities')) {
    throw new DomainRuleError(
      'PRODUCTION_RUN_INPUTS_REQUIRED',
      'ProductionRun input requires positive consumed quantities.',
    );
  }
  if (lower.includes('cannabis_run_output_positive_quantities')) {
    throw new DomainRuleError(
      'PRODUCTION_RUN_OUTPUTS_REQUIRED',
      'ProductionRun output requires positive yielded mass or discrete units.',
    );
  }
  if (lower.includes('disagrees with sum of')) {
    throw new DomainRuleError(
      'PRODUCTION_RUN_TOTAL_MISMATCH',
      'ProductionRun cached total disagrees with the sum of its child rows.',
    );
  }
  if (lower.includes('tenth-gram mass-balance equation violated')) {
    throw new DomainRuleError(
      'PRODUCTION_RUN_MASS_BALANCE_VIOLATED',
      'ProductionRun tenth-gram mass-balance equation was violated.',
    );
  }
  if (
    lower.includes('verifiedbyqapuserid') ||
    lower.includes('2.0%') ||
    lower.includes('requiresqapvariancereview')
  ) {
    throw new DomainRuleError(
      'QAP_VARIANCE_REVIEW_REQUIRED',
      'ProductionRun variance exceeds the 2.0% threshold and requires output complianceHold or active QAP/CFO sign-off.',
    );
  }
  if (lower.includes('voidreason')) {
    throw new DomainRuleError(
      'PRODUCTION_RUN_VOID_REASON_REQUIRED',
      'Voiding a ProductionRun requires a voidReason of at least 5 characters.',
    );
  }
  if (lower.includes('illegal backward productionrun')) {
    throw new DomainRuleError(
      'INVALID_PRODUCTION_RUN_TRANSITION',
      'Invalid ProductionRun status transition.',
    );
  }
  if (
    lower.includes('cannabis_destruction_stream_rules') ||
    lower.includes('cannabis_destruction_second_witness_distinct')
  ) {
    throw new DomainRuleError(
      'DESTRUCTION_SELF_WITNESS_FORBIDDEN',
      'Destruction witness rules violated: distinct active witness(es) required.',
    );
  }

  throw error;
}

const LOT_INCLUDE = {
  strain: { select: { name: true } },
  storageLocation: { select: { fullQrBarcode: true } },
} as const;

type PrismaLotRow = Prisma.CannabisLotGetPayload<{
  include: typeof LOT_INCLUDE;
}>;

function mapLotRow(row: PrismaLotRow): LockedProductionLotRecord {
  return {
    id: row.id.toLowerCase(),
    organizationId: row.organizationId.toLowerCase(),
    lotBarcode: row.lotBarcode,
    strainId: row.strainId.toLowerCase(),
    strainName: row.strain.name,
    parentMotherLotId: row.parentMotherLotId
      ? row.parentMotherLotId.toLowerCase()
      : null,
    lotStage: row.lotStage,
    trackingUnit: row.trackingUnit,
    discreteUnits: row.discreteUnits,
    netMassTenthGrams: row.netMassTenthGrams,
    flowerMassTenthGrams: row.flowerMassTenthGrams,
    nonFlowerMassTenthGrams: row.nonFlowerMassTenthGrams,
    totalThcMg: row.totalThcMg,
    isGrownOnSite: row.isGrownOnSite,
    roomCode: row.roomCode,
    storageLocationId: row.storageLocationId
      ? row.storageLocationId.toLowerCase()
      : null,
    locationBarcode: row.storageLocation?.fullQrBarcode ?? null,
    complianceHold: row.complianceHold,
    nncpNoticeId: row.nncpNoticeId,
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

const PRODUCTION_RUN_INCLUDE = {
  inputs: {
    include: {
      sourceLot: {
        select: {
          lotBarcode: true,
          lotStage: true,
          roomCode: true,
          isGrownOnSite: true,
          totalThcMg: true,
          strain: { select: { name: true } },
        },
      },
    },
    orderBy: [{ sourceLotId: 'asc' }],
  },
  outputs: {
    include: {
      outputLot: {
        select: {
          lotBarcode: true,
          lotStage: true,
          roomCode: true,
          isGrownOnSite: true,
          complianceHold: true,
          strain: { select: { name: true } },
        },
      },
    },
    orderBy: [{ outputLotId: 'asc' }],
  },
  canonicalEvents: {
    include: {
      cannabisLot: {
        select: { lotBarcode: true },
      },
    },
    orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
  },
} satisfies Prisma.ProductionRunInclude;

type PrismaProductionRunRow = Prisma.ProductionRunGetPayload<{
  include: typeof PRODUCTION_RUN_INCLUDE;
}>;

const PRODUCTION_RUN_INPUTS_ONLY_INCLUDE = {
  inputs: {
    include: {
      sourceLot: {
        select: {
          lotBarcode: true,
          lotStage: true,
          roomCode: true,
          isGrownOnSite: true,
          totalThcMg: true,
          strain: { select: { name: true } },
        },
      },
    },
    orderBy: [{ sourceLotId: 'asc' }],
  },
} satisfies Prisma.ProductionRunInclude;

type PrismaProductionRunInputsOnlyRow = Prisma.ProductionRunGetPayload<{
  include: typeof PRODUCTION_RUN_INPUTS_ONLY_INCLUDE;
}>;

function mapCanonicalEventRow(row: {
  id: string;
  organizationId: string;
  cannabisLotId: string;
  cannabisLot: { lotBarcode: string };
  productionRunId: string | null;
  destructionLogId: string | null;
  eventType: CanonicalEventRecord['eventType'];
  ctlsReportingCategory: string;
  netMassTenthGrams: bigint;
  flowerMassTenthGrams: bigint;
  nonFlowerMassTenthGrams: bigint;
  discreteUnits: number;
  totalThcMg: bigint | null;
  reversesCanonicalEventId: string | null;
  reasonNote: string | null;
  recordedByUserId: string;
  idempotencyKey: string;
  occurredAt: Date;
}): CanonicalEventRecord {
  return {
    id: row.id.toLowerCase(),
    organizationId: row.organizationId.toLowerCase(),
    cannabisLotId: row.cannabisLotId.toLowerCase(),
    lotBarcode: row.cannabisLot.lotBarcode,
    productionRunId: row.productionRunId
      ? row.productionRunId.toLowerCase()
      : null,
    destructionLogId: row.destructionLogId
      ? row.destructionLogId.toLowerCase()
      : null,
    eventType: row.eventType,
    ctlsReportingCategory: row.ctlsReportingCategory as CtlsReportingClass,
    netMassTenthGrams: row.netMassTenthGrams,
    flowerMassTenthGrams: row.flowerMassTenthGrams,
    nonFlowerMassTenthGrams: row.nonFlowerMassTenthGrams,
    discreteUnits: row.discreteUnits,
    totalThcMg: row.totalThcMg,
    reversesCanonicalEventId: row.reversesCanonicalEventId
      ? row.reversesCanonicalEventId.toLowerCase()
      : null,
    reasonNote: row.reasonNote,
    recordedByUserId: row.recordedByUserId.toLowerCase(),
    idempotencyKey: row.idempotencyKey,
    occurredAt: row.occurredAt,
  };
}

function mapProductionRunRow(
  row: PrismaProductionRunRow | PrismaProductionRunInputsOnlyRow,
): ProductionRunRecord {
  const outputs = 'outputs' in row ? row.outputs : [];
  const canonicalEvents = 'canonicalEvents' in row ? row.canonicalEvents : [];
  return {
    id: row.id.toLowerCase(),
    organizationId: row.organizationId.toLowerCase(),
    runNumber: row.runNumber,
    runType: row.runType,
    status: row.status,
    totalInputMassTenthGrams: row.totalInputMassTenthGrams,
    totalOutputMassTenthGrams: row.totalOutputMassTenthGrams,
    processLossMassTenthGrams: row.processLossMassTenthGrams,
    destroyedByproductMassTenthGrams: row.destroyedByproductMassTenthGrams,
    unaccountedVarianceTenthGrams: row.unaccountedVarianceTenthGrams,
    variancePercentage: row.variancePercentage.toString(),
    requiresQapVarianceReview: row.requiresQapVarianceReview,
    qapVarianceReasonNote: row.qapVarianceReasonNote,
    executedByUserId: row.executedByUserId.toLowerCase(),
    verifiedByQapUserId: row.verifiedByQapUserId
      ? row.verifiedByQapUserId.toLowerCase()
      : null,
    voidReason: row.voidReason,
    voidedAt: row.voidedAt,
    reversesProductionRunId: row.reversesProductionRunId
      ? row.reversesProductionRunId.toLowerCase()
      : null,
    startedAt: row.startedAt,
    completedAt: row.completedAt,
    inputs: row.inputs.map((i) => ({
      id: i.id.toLowerCase(),
      organizationId: i.organizationId.toLowerCase(),
      productionRunId: i.productionRunId.toLowerCase(),
      sourceLotId: i.sourceLotId.toLowerCase(),
      sourceLotBarcode: i.sourceLot.lotBarcode,
      sourceLotStage: i.sourceLot.lotStage,
      strainName: i.sourceLot.strain.name,
      sourceRoomCode: i.sourceLot.roomCode,
      sourceIsGrownOnSite: i.sourceLot.isGrownOnSite,
      sourceLotTotalThcMg: i.sourceLot.totalThcMg,
      consumedMassTenthGrams: i.consumedMassTenthGrams,
      consumedFlowerMassTenthGrams: i.consumedFlowerMassTenthGrams,
      consumedNonFlowerMassTenthGrams: i.consumedNonFlowerMassTenthGrams,
      consumedDiscreteUnits: i.consumedDiscreteUnits,
      consumedTotalThcMg: i.consumedTotalThcMg,
    })),
    outputs: outputs.map((o) => ({
      id: o.id.toLowerCase(),
      organizationId: o.organizationId.toLowerCase(),
      productionRunId: o.productionRunId.toLowerCase(),
      outputLotId: o.outputLotId.toLowerCase(),
      outputLotBarcode: o.outputLot.lotBarcode,
      outputLotStage: o.outputLot.lotStage,
      strainName: o.outputLot.strain.name,
      outputRoomCode: o.outputLot.roomCode,
      outputIsGrownOnSite: o.outputLot.isGrownOnSite,
      outputComplianceHold: o.outputLot.complianceHold,
      yieldedMassTenthGrams: o.yieldedMassTenthGrams,
      yieldedFlowerMassTenthGrams: o.yieldedFlowerMassTenthGrams,
      yieldedNonFlowerMassTenthGrams: o.yieldedNonFlowerMassTenthGrams,
      yieldedDiscreteUnits: o.yieldedDiscreteUnits,
      yieldedTotalThcMg: o.yieldedTotalThcMg,
    })),
    canonicalEvents: canonicalEvents.map(mapCanonicalEventRow),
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
  fullQrBarcode: string;
}

/**
 * Production `ProductionAndDestructionRepository` backed strictly by
 * `withTenantTransaction` (`FORCE ROW LEVEL SECURITY` as `erp_app_user`)
 * with parameterized `tx.$queryRaw` row locks (`FOR UPDATE`) and finalization
 * advisory locks.
 */
export function createPrismaProductionAndDestructionRepository(options?: {
  readonly prisma?: PrismaClient;
}): ProductionAndDestructionRepository {
  const explicitPrisma = options?.prisma;

  return {
    async withTenantTransaction<T>(
      ctx: TenantExecutionContext,
      fn: (tx: ProductionAndDestructionTx) => Promise<T>,
    ): Promise<T> {
      const prismaClient = await resolveRuntimePrisma(explicitPrisma);

      try {
        return await withTenantTransaction(prismaClient, ctx, async (tx) => {
          const txAdapter: ProductionAndDestructionTx = {
            async acquireFinalizationAdvisoryLock(
              organizationId: string,
            ): Promise<void> {
              const [k1, k2] = finalizationAdvisoryLockKeys(organizationId);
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
            ): Promise<StoredIssue24CommandReceipt | null> {
              const audit = await tx.auditLog.findFirst({
                where: { organizationId, id: receiptAuditId },
                select: { id: true, nextState: true },
              });
              if (!audit) {
                return null;
              }
              return parseIssue24ReceiptNextState(audit.id, audit.nextState);
            },

            async findCanonicalEventByIdempotencyKey(
              organizationId: string,
              idempotencyKey: string,
            ) {
              const row = await tx.canonicalInventoryEvent.findFirst({
                where: { organizationId, idempotencyKey },
                select: { id: true },
              });
              return row ? { id: row.id.toLowerCase() } : null;
            },

            async findCustodyEventByIdempotencyKey(
              organizationId: string,
              idempotencyKey: string,
            ) {
              const row = await tx.custodyEvent.findFirst({
                where: { organizationId, idempotencyKey },
                select: { id: true },
              });
              return row ? { id: row.id.toLowerCase() } : null;
            },

            async listStrains(
              organizationId: string,
            ): Promise<readonly ProductionStrainSummary[]> {
              const rows = await tx.cannabisStrain.findMany({
                where: { organizationId },
                orderBy: [{ name: 'asc' }],
                select: { id: true, name: true, lineage: true },
              });
              return rows.map((r) => ({
                id: r.id.toLowerCase(),
                name: r.name,
                lineage: r.lineage,
              }));
            },

            async findStrainById(
              organizationId: string,
              strainId: string,
            ): Promise<ProductionStrainSummary | null> {
              const row = await tx.cannabisStrain.findFirst({
                where: { organizationId, id: strainId },
                select: { id: true, name: true, lineage: true },
              });
              return row
                ? {
                    id: row.id.toLowerCase(),
                    name: row.name,
                    lineage: row.lineage,
                  }
                : null;
            },

            async listCannabisLocations(
              organizationId: string,
            ): Promise<readonly ProductionLocationSummary[]> {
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
            ): Promise<LockedProductionStorageLocation | null> {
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
                fullQrBarcode: row.fullQrBarcode,
              };
            },

            async listLots(
              organizationId: string,
            ): Promise<readonly LockedProductionLotRecord[]> {
              const rows = await tx.cannabisLot.findMany({
                where: { organizationId },
                include: LOT_INCLUDE,
                orderBy: [{ createdAt: 'desc' }],
              });
              return rows.map(mapLotRow);
            },

            async findLotById(
              organizationId: string,
              lotId: string,
            ): Promise<LockedProductionLotRecord | null> {
              const row = await tx.cannabisLot.findFirst({
                where: { organizationId, id: lotId },
                include: LOT_INCLUDE,
              });
              return row ? mapLotRow(row) : null;
            },

            async findLotForUpdate(
              organizationId: string,
              lookup: {
                readonly lotId?: string;
                readonly lotBarcode?: string;
              },
            ): Promise<LockedProductionLotRecord | null> {
              let lockedIds: Array<{ id: string }>;
              if (lookup.lotId) {
                lockedIds = await tx.$queryRaw<Array<{ id: string }>>`
                  SELECT l."id"::text AS "id"
                  FROM "cannabis"."CannabisLot" l
                  WHERE l."organizationId" = ${organizationId}::uuid
                    AND l."id" = ${lookup.lotId}::uuid
                  FOR UPDATE
                `;
              } else if (lookup.lotBarcode) {
                lockedIds = await tx.$queryRaw<Array<{ id: string }>>`
                  SELECT l."id"::text AS "id"
                  FROM "cannabis"."CannabisLot" l
                  WHERE l."organizationId" = ${organizationId}::uuid
                    AND UPPER(l."lotBarcode") = ${lookup.lotBarcode.trim().toUpperCase()}
                  FOR UPDATE
                `;
              } else {
                return null;
              }

              const match = lockedIds[0];
              if (!match) {
                return null;
              }
              const row = await tx.cannabisLot.findFirst({
                where: { organizationId, id: match.id },
                include: LOT_INCLUDE,
              });
              return row ? mapLotRow(row) : null;
            },

            async lockLotsForUpdateByIds(
              organizationId: string,
              lotIds: readonly string[],
            ): Promise<readonly LockedProductionLotRecord[]> {
              if (lotIds.length === 0) {
                return [];
              }
              const sorted = [...new Set(lotIds)].sort((a, b) =>
                a.localeCompare(b),
              );
              const lockedIds = await tx.$queryRaw<Array<{ id: string }>>`
                SELECT l."id"::text AS "id"
                FROM "cannabis"."CannabisLot" l
                WHERE l."organizationId" = ${organizationId}::uuid
                  AND l."id" = ANY(${sorted}::uuid[])
                ORDER BY l."id" ASC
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
                include: LOT_INCLUDE,
                orderBy: [{ id: 'asc' }],
              });
              return rows.map(mapLotRow);
            },

            async createLot(input): Promise<LockedProductionLotRecord> {
              try {
                const created = await tx.cannabisLot.create({
                  data: {
                    id: input.id,
                    organizationId: input.organizationId,
                    lotBarcode: input.lotBarcode,
                    strainId: input.strainId,
                    parentMotherLotId: input.parentMotherLotId,
                    lotStage: input.lotStage,
                    roomCode: input.roomCode,
                    trackingUnit: input.trackingUnit,
                    discreteUnits: input.discreteUnits,
                    netMassTenthGrams: input.netMassTenthGrams,
                    flowerMassTenthGrams: input.flowerMassTenthGrams,
                    nonFlowerMassTenthGrams: input.nonFlowerMassTenthGrams,
                    totalThcMg: input.totalThcMg,
                    isGrownOnSite: input.isGrownOnSite,
                    nncpNoticeId: input.nncpNoticeId,
                    storageLocationId: input.storageLocationId,
                    complianceHold: input.complianceHold,
                    version: 1,
                  },
                  include: LOT_INCLUDE,
                });
                return mapLotRow(created);
              } catch (err) {
                if (
                  isUniqueConstraintError(err, [
                    'lotBarcode',
                    'CannabisLot_lotBarcode_key',
                  ])
                ) {
                  throw new ProductionAndDestructionError(
                    'LOT_BARCODE_CONFLICT',
                    `CannabisLot barcode "${input.lotBarcode}" already exists.`,
                  );
                }
                throw err;
              }
            },

            async updateLotBalancesAndFlags(
              input,
            ): Promise<LockedProductionLotRecord> {
              const updated = await tx.cannabisLot.updateMany({
                where: {
                  organizationId: input.organizationId,
                  id: input.lotId,
                  version: input.expectedVersion,
                },
                data: {
                  discreteUnits: input.discreteUnits,
                  netMassTenthGrams: input.netMassTenthGrams,
                  flowerMassTenthGrams: input.flowerMassTenthGrams,
                  nonFlowerMassTenthGrams: input.nonFlowerMassTenthGrams,
                  totalThcMg: input.totalThcMg,
                  isGrownOnSite: input.isGrownOnSite,
                  roomCode: input.roomCode,
                  complianceHold: input.complianceHold,
                  version: { increment: 1 },
                },
              });

              if (updated.count !== 1) {
                throw new ProductionAndDestructionError(
                  'CONCURRENCY_CONFLICT',
                  `Concurrent update detected on CannabisLot "${input.lotId}".`,
                );
              }

              const reloaded = await tx.cannabisLot.findFirst({
                where: { organizationId: input.organizationId, id: input.lotId },
                include: LOT_INCLUDE,
              });
              if (!reloaded) {
                throw new ProductionAndDestructionError(
                  'PRODUCTION_INTEGRITY_ERROR',
                  `Updated CannabisLot "${input.lotId}" could not be reloaded.`,
                );
              }
              return mapLotRow(reloaded);
            },

            async findLotEstablishedCtlsCategories(
              organizationId: string,
              lotIds: readonly string[],
            ): Promise<ReadonlyMap<string, CtlsReportingClass>> {
              const map = new Map<string, CtlsReportingClass>();
              if (lotIds.length === 0) {
                return map;
              }
              const rows = await tx.canonicalInventoryEvent.findMany({
                where: {
                  organizationId,
                  cannabisLotId: { in: [...new Set(lotIds)] },
                },
                orderBy: [
                  { cannabisLotId: 'asc' },
                  { occurredAt: 'asc' },
                  { id: 'asc' },
                ],
                distinct: ['cannabisLotId'],
                select: {
                  cannabisLotId: true,
                  ctlsReportingCategory: true,
                },
              });
              for (const row of rows) {
                const lotId = row.cannabisLotId.toLowerCase();
                if (!map.has(lotId)) {
                  map.set(lotId, row.ctlsReportingCategory as CtlsReportingClass);
                }
              }
              return map;
            },

            async listProductionRuns(
              organizationId: string,
            ): Promise<readonly ProductionRunRecord[]> {
              const rows = await tx.productionRun.findMany({
                where: { organizationId },
                include: PRODUCTION_RUN_INCLUDE,
                orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
              });
              return rows.map(mapProductionRunRow);
            },

            async findProductionRunById(
              organizationId: string,
              productionRunId: string,
            ): Promise<ProductionRunRecord | null> {
              const row = await tx.productionRun.findFirst({
                where: { organizationId, id: productionRunId },
                include: PRODUCTION_RUN_INCLUDE,
              });
              return row ? mapProductionRunRow(row) : null;
            },

            async findProductionRunForUpdate(
              organizationId: string,
              productionRunId: string,
            ): Promise<ProductionRunRecord | null> {
              const locked = await tx.$queryRaw<Array<{ id: string }>>`
                SELECT p."id"::text AS "id"
                FROM "cannabis"."ProductionRun" p
                WHERE p."organizationId" = ${organizationId}::uuid
                  AND p."id" = ${productionRunId}::uuid
                FOR UPDATE
              `;
              if (!locked[0]) {
                return null;
              }
              const row = await tx.productionRun.findFirst({
                where: { organizationId, id: locked[0].id },
                include: PRODUCTION_RUN_INCLUDE,
              });
              return row ? mapProductionRunRow(row) : null;
            },

            async listFinalizedRunsInCalendarYear(
              organizationId: string,
              calendarYear: number,
            ): Promise<readonly ProductionRunRecord[]> {
              const startOfYear = new Date(
                Date.UTC(calendarYear, 0, 1, 0, 0, 0, 0),
              );
              const startOfNextYear = new Date(
                Date.UTC(calendarYear + 1, 0, 1, 0, 0, 0, 0),
              );
              const rows = await tx.productionRun.findMany({
                where: {
                  organizationId,
                  status: 'FINALIZED',
                  completedAt: {
                    gte: startOfYear,
                    lt: startOfNextYear,
                  },
                },
                include: PRODUCTION_RUN_INPUTS_ONLY_INCLUDE,
                orderBy: [{ completedAt: 'asc' }, { id: 'asc' }],
              });
              return rows.map(mapProductionRunRow);
            },

            async createProductionRun(input): Promise<ProductionRunRecord> {
              try {
                const created = await tx.productionRun.create({
                  data: {
                    id: input.id,
                    organizationId: input.organizationId,
                    runNumber: input.runNumber,
                    runType: input.runType,
                    status: 'DRAFT',
                    executedByUserId: input.executedByUserId,
                    reversesProductionRunId: input.reversesProductionRunId,
                    startedAt: input.startedAt,
                  },
                  include: PRODUCTION_RUN_INCLUDE,
                });
                return mapProductionRunRow(created);
              } catch (err) {
                if (
                  isUniqueConstraintError(err, [
                    'runNumber',
                    'ProductionRun_organizationId_runNumber_key',
                  ])
                ) {
                  throw new ProductionAndDestructionError(
                    'RUN_NUMBER_CONFLICT',
                    `ProductionRun runNumber "${input.runNumber}" already exists.`,
                  );
                }
                translatePostgresConstraintOrTriggerError(err);
              }
            },

            async startProductionRun(input): Promise<ProductionRunRecord> {
              try {
                const updated = await tx.productionRun.update({
                  where: {
                    organizationId_id: {
                      organizationId: input.organizationId,
                      id: input.productionRunId,
                    },
                  },
                  data: {
                    status: 'IN_PROGRESS',
                    startedAt: input.startedAt,
                  },
                  include: PRODUCTION_RUN_INCLUDE,
                });
                return mapProductionRunRow(updated);
              } catch (err) {
                translatePostgresConstraintOrTriggerError(err);
              }
            },

            async upsertProductionRunInput(input): Promise<void> {
              try {
                await tx.productionRunInput.upsert({
                  where: {
                    organizationId_productionRunId_sourceLotId: {
                      organizationId: input.organizationId,
                      productionRunId: input.productionRunId,
                      sourceLotId: input.sourceLotId,
                    },
                  },
                  create: {
                    id: input.id,
                    organizationId: input.organizationId,
                    productionRunId: input.productionRunId,
                    sourceLotId: input.sourceLotId,
                    consumedMassTenthGrams: input.consumedMassTenthGrams,
                    consumedFlowerMassTenthGrams:
                      input.consumedFlowerMassTenthGrams,
                    consumedNonFlowerMassTenthGrams:
                      input.consumedNonFlowerMassTenthGrams,
                    consumedDiscreteUnits: input.consumedDiscreteUnits,
                    consumedTotalThcMg: input.consumedTotalThcMg,
                  },
                  update: {
                    consumedMassTenthGrams: input.consumedMassTenthGrams,
                    consumedFlowerMassTenthGrams:
                      input.consumedFlowerMassTenthGrams,
                    consumedNonFlowerMassTenthGrams:
                      input.consumedNonFlowerMassTenthGrams,
                    consumedDiscreteUnits: input.consumedDiscreteUnits,
                    consumedTotalThcMg: input.consumedTotalThcMg,
                  },
                });
              } catch (err) {
                translatePostgresConstraintOrTriggerError(err);
              }
            },

            async deleteProductionRunInput(input): Promise<boolean> {
              try {
                const deleted = await tx.productionRunInput.deleteMany({
                  where: {
                    organizationId: input.organizationId,
                    productionRunId: input.productionRunId,
                    sourceLotId: input.sourceLotId,
                  },
                });
                return deleted.count > 0;
              } catch (err) {
                translatePostgresConstraintOrTriggerError(err);
              }
            },

            async upsertProductionRunOutput(input): Promise<void> {
              try {
                await tx.productionRunOutput.upsert({
                  where: {
                    organizationId_productionRunId_outputLotId: {
                      organizationId: input.organizationId,
                      productionRunId: input.productionRunId,
                      outputLotId: input.outputLotId,
                    },
                  },
                  create: {
                    id: input.id,
                    organizationId: input.organizationId,
                    productionRunId: input.productionRunId,
                    outputLotId: input.outputLotId,
                    yieldedMassTenthGrams: input.yieldedMassTenthGrams,
                    yieldedFlowerMassTenthGrams:
                      input.yieldedFlowerMassTenthGrams,
                    yieldedNonFlowerMassTenthGrams:
                      input.yieldedNonFlowerMassTenthGrams,
                    yieldedDiscreteUnits: input.yieldedDiscreteUnits,
                    yieldedTotalThcMg: input.yieldedTotalThcMg,
                  },
                  update: {
                    yieldedMassTenthGrams: input.yieldedMassTenthGrams,
                    yieldedFlowerMassTenthGrams:
                      input.yieldedFlowerMassTenthGrams,
                    yieldedNonFlowerMassTenthGrams:
                      input.yieldedNonFlowerMassTenthGrams,
                    yieldedDiscreteUnits: input.yieldedDiscreteUnits,
                    yieldedTotalThcMg: input.yieldedTotalThcMg,
                  },
                });
              } catch (err) {
                translatePostgresConstraintOrTriggerError(err);
              }
            },

            async deleteProductionRunOutput(input): Promise<boolean> {
              try {
                const deleted = await tx.productionRunOutput.deleteMany({
                  where: {
                    organizationId: input.organizationId,
                    productionRunId: input.productionRunId,
                    outputLotId: input.outputLotId,
                  },
                });
                return deleted.count > 0;
              } catch (err) {
                translatePostgresConstraintOrTriggerError(err);
              }
            },

            async updateProductionRunCachedTotals(input): Promise<void> {
              try {
                await tx.productionRun.update({
                  where: {
                    organizationId_id: {
                      organizationId: input.organizationId,
                      id: input.productionRunId,
                    },
                  },
                  data: {
                    totalInputMassTenthGrams: input.totalInputMassTenthGrams,
                    totalOutputMassTenthGrams: input.totalOutputMassTenthGrams,
                  },
                });
              } catch (err) {
                translatePostgresConstraintOrTriggerError(err);
              }
            },

            async voidProductionRun(input): Promise<ProductionRunRecord> {
              try {
                const updated = await tx.productionRun.update({
                  where: {
                    organizationId_id: {
                      organizationId: input.organizationId,
                      id: input.productionRunId,
                    },
                  },
                  data: {
                    status: 'VOIDED',
                    voidReason: input.voidReason,
                    voidedAt: input.voidedAt,
                  },
                  include: PRODUCTION_RUN_INCLUDE,
                });
                return mapProductionRunRow(updated);
              } catch (err) {
                translatePostgresConstraintOrTriggerError(err);
              }
            },

            async finalizeProductionRun(input): Promise<ProductionRunRecord> {
              try {
                const updated = await tx.productionRun.update({
                  where: {
                    organizationId_id: {
                      organizationId: input.organizationId,
                      id: input.productionRunId,
                    },
                  },
                  data: {
                    status: 'FINALIZED',
                    totalInputMassTenthGrams: input.totalInputMassTenthGrams,
                    totalOutputMassTenthGrams: input.totalOutputMassTenthGrams,
                    processLossMassTenthGrams: input.processLossMassTenthGrams,
                    destroyedByproductMassTenthGrams:
                      input.destroyedByproductMassTenthGrams,
                    unaccountedVarianceTenthGrams:
                      input.unaccountedVarianceTenthGrams,
                    variancePercentage: input.variancePercentage,
                    requiresQapVarianceReview: input.requiresQapVarianceReview,
                    qapVarianceReasonNote: input.qapVarianceReasonNote,
                    verifiedByQapUserId: input.verifiedByQapUserId,
                    completedAt: input.completedAt,
                  },
                  include: PRODUCTION_RUN_INCLUDE,
                });
                return mapProductionRunRow(updated);
              } catch (err) {
                translatePostgresConstraintOrTriggerError(err);
              }
            },

            async findCanonicalEventById(
              organizationId: string,
              eventId: string,
            ): Promise<CanonicalEventRecord | null> {
              const row = await tx.canonicalInventoryEvent.findFirst({
                where: { organizationId, id: eventId },
                include: {
                  cannabisLot: { select: { lotBarcode: true } },
                },
              });
              return row ? mapCanonicalEventRow(row) : null;
            },

            async createCanonicalInventoryEvent(
              input,
            ): Promise<CanonicalEventRecord> {
              try {
                const created = await tx.canonicalInventoryEvent.create({
                  data: {
                    id: input.id,
                    organizationId: input.organizationId,
                    cannabisLotId: input.cannabisLotId,
                    productionRunId: input.productionRunId,
                    destructionLogId: input.destructionLogId,
                    eventType: input.eventType,
                    ctlsReportingCategory: input.ctlsReportingCategory,
                    netMassTenthGrams: input.netMassTenthGrams,
                    flowerMassTenthGrams: input.flowerMassTenthGrams,
                    nonFlowerMassTenthGrams: input.nonFlowerMassTenthGrams,
                    discreteUnits: input.discreteUnits,
                    totalThcMg: input.totalThcMg,
                    reversesCanonicalEventId: input.reversesCanonicalEventId,
                    reasonNote: input.reasonNote,
                    recordedByUserId: input.recordedByUserId,
                    idempotencyKey: input.idempotencyKey,
                    occurredAt: input.occurredAt,
                  },
                  include: {
                    cannabisLot: { select: { lotBarcode: true } },
                  },
                });
                return mapCanonicalEventRow(created);
              } catch (err) {
                if (
                  isUniqueConstraintError(err, [
                    'idempotencyKey',
                    'CanonicalInventoryEvent_idempotencyKey_key',
                  ])
                ) {
                  throw new ProductionAndDestructionError(
                    'IDEMPOTENCY_KEY_REUSED',
                    'CanonicalInventoryEvent idempotencyKey already exists.',
                  );
                }
                throw err;
              }
            },

            async createCustodyEvent(input): Promise<{ readonly id: string }> {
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
                  throw new ProductionAndDestructionError(
                    'IDEMPOTENCY_KEY_REUSED',
                    'CustodyEvent idempotencyKey already exists.',
                  );
                }
                throw err;
              }
            },

            async findReversalRunReasonNotes(
              organizationId: string,
              runIds: readonly string[],
            ): Promise<ReadonlyMap<string, string>> {
              const map = new Map<string, string>();
              if (runIds.length === 0) {
                return map;
              }
              const rows = await tx.auditLog.findMany({
                where: {
                  organizationId,
                  entityType: 'ProductionRun',
                  entityId: { in: [...new Set(runIds)] },
                  action:
                    PRODUCTION_AND_DESTRUCTION_AUDIT_ACTIONS.REVERSAL_RUN_CREATED,
                },
                orderBy: [{ createdAt: 'desc' }],
                select: {
                  entityId: true,
                  nextState: true,
                },
              });
              for (const row of rows) {
                const key = row.entityId.toLowerCase();
                if (map.has(key)) {
                  continue;
                }
                if (
                  row.nextState &&
                  typeof row.nextState === 'object' &&
                  !Array.isArray(row.nextState)
                ) {
                  const reasonNote = (
                    row.nextState as Record<string, unknown>
                  ).reasonNote;
                  if (typeof reasonNote === 'string' && reasonNote.trim()) {
                    map.set(key, reasonNote.trim());
                  }
                }
              }
              return map;
            },

            async findActiveOrganizationMember(
              organizationId: string,
              userId: string,
            ): Promise<ActiveMemberInfo | null> {
              const row = await tx.organizationMembership.findFirst({
                where: {
                  organizationId,
                  userId,
                },
                select: {
                  userId: true,
                  role: true,
                  isActive: true,
                  user: {
                    select: {
                      fullName: true,
                      isActive: true,
                    },
                  },
                },
              });
              if (!row) {
                return null;
              }
              return {
                userId: row.userId.toLowerCase(),
                fullName: row.user.fullName,
                role: row.role,
                userIsActive: row.user.isActive,
                membershipIsActive: row.isActive,
              };
            },

            async listActiveOrganizationMembers(
              organizationId: string,
            ): Promise<readonly ActiveMemberInfo[]> {
              const rows = await tx.organizationMembership.findMany({
                where: {
                  organizationId,
                  isActive: true,
                  user: { isActive: true },
                },
                select: {
                  userId: true,
                  role: true,
                  isActive: true,
                  user: {
                    select: {
                      fullName: true,
                      isActive: true,
                    },
                  },
                },
                orderBy: [{ user: { fullName: 'asc' } }],
              });
              return rows.map((row) => ({
                userId: row.userId.toLowerCase(),
                fullName: row.user.fullName,
                role: row.role,
                userIsActive: row.user.isActive,
                membershipIsActive: row.isActive,
              }));
            },

            async listDestructionLogs(
              organizationId: string,
            ): Promise<readonly CannabisDestructionLogRecord[]> {
              const rows = await tx.cannabisDestructionLog.findMany({
                where: { organizationId },
                include: {
                  lot: {
                    select: {
                      lotBarcode: true,
                      lotStage: true,
                      strain: { select: { name: true } },
                    },
                  },
                  canonicalEvents: {
                    select: {
                      id: true,
                      ctlsReportingCategory: true,
                    },
                    orderBy: [{ occurredAt: 'asc' }],
                    take: 1,
                  },
                },
                orderBy: [{ destroyedAt: 'desc' }, { id: 'desc' }],
              });

              return rows.map((row) => ({
                id: row.id.toLowerCase(),
                organizationId: row.organizationId.toLowerCase(),
                lotId: row.lotId.toLowerCase(),
                lotBarcode: row.lot.lotBarcode,
                lotStage: row.lot.lotStage,
                strainName: row.lot.strain.name,
                destructionStream: row.destructionStream,
                destroyedNetMassTenthGrams: row.destroyedNetMassTenthGrams,
                destroyedPlantCount: row.destroyedPlantCount,
                destructionReason: row.destructionReason,
                destructionMethod: row.destructionMethod,
                attestationStatement: row.attestationStatement,
                evidencePhotoStorageKey: row.evidencePhotoStorageKey,
                primaryUserId: row.primaryUserId.toLowerCase(),
                witnessUserId: row.witnessUserId
                  ? row.witnessUserId.toLowerCase()
                  : null,
                secondWitnessUserId: row.secondWitnessUserId
                  ? row.secondWitnessUserId.toLowerCase()
                  : null,
                destroyedAt: row.destroyedAt,
                canonicalEventId: row.canonicalEvents[0]?.id
                  ? row.canonicalEvents[0].id.toLowerCase()
                  : null,
                ctlsReportingCategory:
                  (row.canonicalEvents[0]?.ctlsReportingCategory as
                    | CtlsReportingClass
                    | undefined) ?? null,
              }));
            },

            async createDestructionLog(
              input,
            ): Promise<CannabisDestructionLogRecord> {
              try {
                const created = await tx.cannabisDestructionLog.create({
                  data: {
                    id: input.id,
                    organizationId: input.organizationId,
                    lotId: input.lotId,
                    destructionStream: input.destructionStream,
                    destroyedNetMassTenthGrams:
                      input.destroyedNetMassTenthGrams,
                    destroyedPlantCount: input.destroyedPlantCount,
                    destructionReason: input.destructionReason,
                    destructionMethod: input.destructionMethod,
                    attestationStatement: input.attestationStatement,
                    evidencePhotoStorageKey: input.evidencePhotoStorageKey,
                    primaryUserId: input.primaryUserId,
                    witnessUserId: input.witnessUserId,
                    secondWitnessUserId: input.secondWitnessUserId,
                    destroyedAt: input.destroyedAt,
                  },
                  include: {
                    lot: {
                      select: {
                        lotBarcode: true,
                        lotStage: true,
                        strain: { select: { name: true } },
                      },
                    },
                  },
                });
                return {
                  id: created.id.toLowerCase(),
                  organizationId: created.organizationId.toLowerCase(),
                  lotId: created.lotId.toLowerCase(),
                  lotBarcode: created.lot.lotBarcode,
                  lotStage: created.lot.lotStage,
                  strainName: created.lot.strain.name,
                  destructionStream: created.destructionStream,
                  destroyedNetMassTenthGrams:
                    created.destroyedNetMassTenthGrams,
                  destroyedPlantCount: created.destroyedPlantCount,
                  destructionReason: created.destructionReason,
                  destructionMethod: created.destructionMethod,
                  attestationStatement: created.attestationStatement,
                  evidencePhotoStorageKey: created.evidencePhotoStorageKey,
                  primaryUserId: created.primaryUserId.toLowerCase(),
                  witnessUserId: created.witnessUserId
                    ? created.witnessUserId.toLowerCase()
                    : null,
                  secondWitnessUserId: created.secondWitnessUserId
                    ? created.secondWitnessUserId.toLowerCase()
                    : null,
                  destroyedAt: created.destroyedAt,
                  canonicalEventId: null,
                  ctlsReportingCategory: null,
                };
              } catch (err) {
                translatePostgresConstraintOrTriggerError(err);
              }
            },

            async createAuditLog(input): Promise<{ readonly id: string }> {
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
                    ...(input.createdAt ? { createdAt: input.createdAt } : {}),
                  },
                  select: { id: true },
                });
                return { id: created.id.toLowerCase() };
              } catch (err) {
                if (isUniqueConstraintError(err, ['AuditLog_pkey', 'id'])) {
                  throw new ProductionAndDestructionError(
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
 * Production composition root for FR-CAN-02 M:N production runs.
 */
export function createProductionRunUseCase(options?: {
  readonly prisma?: PrismaClient;
}): ProductionRunUseCase {
  return new ProductionRunUseCase({
    repository: createPrismaProductionAndDestructionRepository(options),
    zoningService: new LocationZoningService(),
  });
}

/**
 * Production composition root for FR-CAN-03 3-stream cannabis destruction.
 */
export function createDestructionUseCase(options?: {
  readonly prisma?: PrismaClient;
  readonly storage?: Pick<IStoragePort, 'uploadPrivateEvidence'>;
}): DestructionUseCase {
  const storage =
    options?.storage ??
    createLazyStorageService({
      securityRepository: createPrismaStorageSecurityRepository({
        prisma: options?.prisma,
      }),
    });

  return new DestructionUseCase({
    repository: createPrismaProductionAndDestructionRepository({
      prisma: options?.prisma,
    }),
    storage,
  });
}
