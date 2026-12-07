import type { PrismaClient } from '@prisma/client';
import type { IStoragePort } from '@/core/ports/storage.port';
import {
  type TenantExecutionContext,
  withTenantTransaction,
} from '@/infrastructure/db/tenant-transaction';
import { translateTenantContextError } from '@/modules/shared-ops/auth';
import { createStorageService } from '@/modules/shared-ops/storage';
import { BuyoutScoreboardQueryService } from './buyout-scoreboard.query';
import {
  LotSpecSheetService,
  type LotSpecSheetPhotoLoader,
} from './lot-spec-sheet.generator';
import {
  CommercialScoreboardError,
  type ScoreboardCanonicalEventRecord,
  type ScoreboardExpenseRecord,
  type ScoreboardLabCoaRecord,
  type ScoreboardLotRecord,
  type ScoreboardOrganizationRecord,
  type ScoreboardProductionRunRecord,
  type ScoreboardRepository,
  type ScoreboardRepositoryData,
  type ScoreboardTx,
  type ScoreboardWholesaleOrderRecord,
} from './scoreboard.contracts';

async function resolveRuntimePrisma(
  explicitPrisma?: PrismaClient,
): Promise<PrismaClient> {
  if (explicitPrisma) {
    return explicitPrisma;
  }
  const mod = await import('@/infrastructure/db/prisma');
  return mod.prisma;
}

export function createPrismaScoreboardRepository(options?: {
  readonly prisma?: PrismaClient;
}): ScoreboardRepository {
  return {
    async withTenantTransaction<T>(
      ctx: TenantExecutionContext,
      fn: (tx: ScoreboardTx) => Promise<T>,
    ): Promise<T> {
      const client = await resolveRuntimePrisma(options?.prisma);
      try {
        return await withTenantTransaction(client, ctx, async (prismaTx) => {
          const txAdapter: ScoreboardTx = {
            async loadScoreboardData(
              organizationId: string,
            ): Promise<ScoreboardRepositoryData> {
              const orgRow = await prismaTx.organization.findUnique({
                where: { id: organizationId },
                select: {
                  id: true,
                  slug: true,
                  name: true,
                  legalEntityName: true,
                  organizationType: true,
                  healthCanadaLicenseNumber: true,
                  craBusinessNumberBn15: true,
                  policyConfigJson: true,
                },
              });
              if (!orgRow) {
                throw new CommercialScoreboardError(
                  'SCOREBOARD_INTEGRITY_ERROR',
                  `Active organization "${organizationId}" not found inside tenant transaction.`,
                );
              }

              const organization: ScoreboardOrganizationRecord = {
                id: orgRow.id.toLowerCase(),
                slug: orgRow.slug,
                name: orgRow.name,
                legalEntityName: orgRow.legalEntityName,
                organizationType: orgRow.organizationType,
                healthCanadaLicenseNumber: orgRow.healthCanadaLicenseNumber,
                craBusinessNumberBn15: orgRow.craBusinessNumberBn15,
                policyConfigJson: orgRow.policyConfigJson,
              };

              const lotRows = await prismaTx.cannabisLot.findMany({
                where: { organizationId },
                include: {
                  strain: {
                    select: {
                      name: true,
                      lineage: true,
                    },
                  },
                },
                orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
              });

              const lots: ScoreboardLotRecord[] = lotRows.map((row) => ({
                id: row.id.toLowerCase(),
                organizationId: row.organizationId.toLowerCase(),
                lotBarcode: row.lotBarcode,
                strainId: row.strainId.toLowerCase(),
                strainName: row.strain.name,
                strainLineage: row.strain.lineage,
                lotStage: row.lotStage,
                pathogenStatus: row.pathogenStatus,
                canopyAreaSqCm: row.canopyAreaSqCm,
                roomCode: row.roomCode,
                netMassTenthGrams: row.netMassTenthGrams,
                flowerMassTenthGrams: row.flowerMassTenthGrams,
                nonFlowerMassTenthGrams: row.nonFlowerMassTenthGrams,
                complianceHold: row.complianceHold,
                labCoaStorageKey: row.labCoaStorageKey,
                macroPhotoUrls: row.macroPhotoUrls,
                qapReleasedAt: row.qapReleasedAt,
                createdAt: row.createdAt,
              }));

              const runRows = await prismaTx.productionRun.findMany({
                where: {
                  organizationId,
                  OR: [
                    { runType: 'DRYING_CURING' },
                    { reversesProductionRunId: { not: null } },
                  ],
                },
                include: {
                  inputs: {
                    include: {
                      sourceLot: {
                        select: {
                          roomCode: true,
                          canopyAreaSqCm: true,
                        },
                      },
                    },
                  },
                  outputs: {
                    include: {
                      outputLot: {
                        select: {
                          lotStage: true,
                          roomCode: true,
                          canopyAreaSqCm: true,
                          strain: { select: { name: true } },
                        },
                      },
                    },
                  },
                },
                orderBy: [{ startedAt: 'asc' }, { id: 'asc' }],
              });

              const productionRuns: ScoreboardProductionRunRecord[] =
                runRows.map((row) => ({
                  id: row.id.toLowerCase(),
                  organizationId: row.organizationId.toLowerCase(),
                  runNumber: row.runNumber,
                  runType: row.runType,
                  status: row.status,
                  reversesProductionRunId: row.reversesProductionRunId
                    ? row.reversesProductionRunId.toLowerCase()
                    : null,
                  startedAt: row.startedAt,
                  completedAt: row.completedAt,
                  totalInputMassTenthGrams: row.totalInputMassTenthGrams,
                  totalOutputMassTenthGrams: row.totalOutputMassTenthGrams,
                  processLossMassTenthGrams: row.processLossMassTenthGrams,
                  inputs: row.inputs.map((inp) => ({
                    id: inp.id.toLowerCase(),
                    sourceLotId: inp.sourceLotId.toLowerCase(),
                    sourceLotRoomCode: inp.sourceLot.roomCode,
                    sourceLotCanopyAreaSqCm: inp.sourceLot.canopyAreaSqCm,
                    consumedMassTenthGrams: inp.consumedMassTenthGrams,
                  })),
                  outputs: row.outputs.map((out) => ({
                    id: out.id.toLowerCase(),
                    outputLotId: out.outputLotId.toLowerCase(),
                    outputLotStage: out.outputLot.lotStage,
                    outputLotRoomCode: out.outputLot.roomCode,
                    outputLotCanopyAreaSqCm: out.outputLot.canopyAreaSqCm,
                    outputLotStrainName: out.outputLot.strain.name,
                    yieldedMassTenthGrams: out.yieldedMassTenthGrams,
                    yieldedFlowerMassTenthGrams: out.yieldedFlowerMassTenthGrams,
                    yieldedNonFlowerMassTenthGrams:
                      out.yieldedNonFlowerMassTenthGrams,
                  })),
                }));

              const dryingRunIds = runRows
                .filter((r) => r.runType === 'DRYING_CURING')
                .map((r) => r.id);

              const eventRows = await prismaTx.canonicalInventoryEvent.findMany({
                where: {
                  organizationId,
                  OR: [
                    { eventType: 'HARVEST_INTAKE' },
                    ...(dryingRunIds.length > 0
                      ? [
                          {
                            eventType: 'PRODUCTION_OUTPUT_YIELD' as const,
                            productionRunId: { in: dryingRunIds },
                          },
                        ]
                      : []),
                    {
                      eventType: 'INVENTORY_ADJUSTMENT',
                      reversesCanonicalEventId: { not: null },
                    },
                  ],
                },
                orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
              });

              const canonicalEvents: ScoreboardCanonicalEventRecord[] =
                eventRows.map((ev) => ({
                  id: ev.id.toLowerCase(),
                  organizationId: ev.organizationId.toLowerCase(),
                  cannabisLotId: ev.cannabisLotId.toLowerCase(),
                  productionRunId: ev.productionRunId
                    ? ev.productionRunId.toLowerCase()
                    : null,
                  eventType: ev.eventType,
                  netMassTenthGrams: ev.netMassTenthGrams,
                  flowerMassTenthGrams: ev.flowerMassTenthGrams,
                  nonFlowerMassTenthGrams: ev.nonFlowerMassTenthGrams,
                  reversesCanonicalEventId: ev.reversesCanonicalEventId
                    ? ev.reversesCanonicalEventId.toLowerCase()
                    : null,
                  occurredAt: ev.occurredAt,
                }));

              const coaRows = await prismaTx.labCoaRecord.findMany({
                where: { organizationId },
                orderBy: [{ testedAt: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
              });

              const labCoaRecords: ScoreboardLabCoaRecord[] = coaRows.map(
                (coa) => ({
                  id: coa.id.toLowerCase(),
                  organizationId: coa.organizationId.toLowerCase(),
                  cannabisLotId: coa.cannabisLotId.toLowerCase(),
                  coaStorageKey: coa.coaStorageKey,
                  coaCertificateNumber: coa.coaCertificateNumber,
                  labName: coa.labName,
                  thcPctBps: coa.thcPctBps,
                  terpenePctBps: coa.terpenePctBps,
                  moisturePctBps: coa.moisturePctBps,
                  microbialPass: coa.microbialPass,
                  heavyMetalsPass: coa.heavyMetalsPass,
                  pesticidesPass: coa.pesticidesPass,
                  testedAt: coa.testedAt,
                  createdAt: coa.createdAt,
                }),
              );

              // Load full tenant Expense ledger (no SQL cutoff filter so cross-cutoff reversals net cleanly)
              const expenseRows = await prismaTx.expense.findMany({
                where: { organizationId },
                orderBy: [{ incurredAt: 'asc' }, { id: 'asc' }],
              });

              const expenses: ScoreboardExpenseRecord[] = expenseRows.map(
                (exp) => ({
                  id: exp.id.toLowerCase(),
                  organizationId: exp.organizationId.toLowerCase(),
                  cannabisLotId: exp.cannabisLotId
                    ? exp.cannabisLotId.toLowerCase()
                    : null,
                  category: exp.category,
                  vendorName: exp.vendorName,
                  description: exp.description,
                  currencyOriginal: exp.currencyOriginal,
                  amountCadMinor: exp.amountCadMinor,
                  itcReceivableCadMinor: exp.itcReceivableCadMinor,
                  isDeferredIntercompanyAccrual:
                    exp.isDeferredIntercompanyAccrual,
                  accrualSettledAt: exp.accrualSettledAt,
                  isReversalEntry: exp.isReversalEntry,
                  reversesExpenseId: exp.reversesExpenseId
                    ? exp.reversesExpenseId.toLowerCase()
                    : null,
                  receiptVerificationState: exp.receiptVerificationState,
                  receiptStorageKey: exp.receiptStorageKey,
                  receiptOcrJson: exp.receiptOcrJson,
                  incurredAt: exp.incurredAt,
                }),
              );

              const wholesaleOrderRows =
                await prismaTx.cannabisWholesaleOrder.findMany({
                  where: { organizationId },
                  include: {
                    lines: {
                      select: {
                        lineItemKind: true,
                        quantityTenthGrams: true,
                        quantityDiscreteUnits: true,
                        lineSubtotalCents: true,
                      },
                    },
                  },
                  orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
                });

              const wholesaleOrders: ScoreboardWholesaleOrderRecord[] =
                wholesaleOrderRows.map((ord) => ({
                  id: ord.id.toLowerCase(),
                  orderNumber: ord.orderNumber,
                  status: ord.status,
                  subtotalCents: ord.subtotalCents,
                  taxCents: ord.taxCents,
                  totalCents: ord.totalCents,
                  amountPaidCents: ord.amountPaidCents,
                  invoicedAt: ord.invoicedAt,
                  shippedAt: ord.shippedAt,
                  deliveredToPurchaserAt: ord.deliveredToPurchaserAt,
                  createdAt: ord.createdAt,
                  lines: ord.lines.map((line) => ({
                    lineItemKind: line.lineItemKind,
                    quantityTenthGrams: line.quantityTenthGrams,
                    quantityDiscreteUnits: line.quantityDiscreteUnits,
                    lineSubtotalCents: line.lineSubtotalCents,
                  })),
                }));

              return {
                organization,
                lots,
                productionRuns,
                canonicalEvents,
                labCoaRecords,
                expenses,
                wholesaleOrders,
              };
            },

            async loadLotSpecSheetSource(organizationId: string, lotId: string) {
              const orgRow = await prismaTx.organization.findUnique({
                where: { id: organizationId },
                select: {
                  id: true,
                  slug: true,
                  name: true,
                  legalEntityName: true,
                  organizationType: true,
                  healthCanadaLicenseNumber: true,
                  craBusinessNumberBn15: true,
                  policyConfigJson: true,
                },
              });
              if (!orgRow) {
                throw new CommercialScoreboardError(
                  'SCOREBOARD_INTEGRITY_ERROR',
                  `Active organization "${organizationId}" not found inside tenant transaction.`,
                );
              }

              const lotRow = await prismaTx.cannabisLot.findFirst({
                where: { organizationId, id: lotId },
                include: {
                  strain: {
                    select: {
                      name: true,
                      lineage: true,
                    },
                  },
                },
              });
              if (!lotRow) {
                return null;
              }

              const latestCoaRow = await prismaTx.labCoaRecord.findFirst({
                where: { organizationId, cannabisLotId: lotRow.id },
                orderBy: [
                  { testedAt: 'desc' },
                  { createdAt: 'desc' },
                  { id: 'desc' },
                ],
              });

              const candidateRunOutputs =
                await prismaTx.productionRunOutput.findMany({
                  where: {
                    organizationId,
                    outputLotId: lotRow.id,
                    productionRun: {
                      status: 'FINALIZED',
                      runType: 'DRYING_CURING',
                      reversesProductionRunId: null,
                    },
                  },
                  include: {
                    productionRun: {
                      select: {
                        id: true,
                        startedAt: true,
                        completedAt: true,
                      },
                    },
                  },
                  orderBy: {
                    productionRun: {
                      startedAt: 'asc',
                    },
                  },
                });

              let harvestChopAt: Date | null = null;
              let cureCompletedAt: Date | null = null;

              if (candidateRunOutputs.length > 0) {
                const candidateRunIds = candidateRunOutputs.map(
                  (o) => o.productionRun.id,
                );
                const reversals = await prismaTx.productionRun.findMany({
                  where: {
                    organizationId,
                    status: 'FINALIZED',
                    reversesProductionRunId: { in: candidateRunIds },
                  },
                  select: { reversesProductionRunId: true },
                });
                const reversedSet = new Set(
                  reversals
                    .map((r) => r.reversesProductionRunId?.toLowerCase())
                    .filter((id): id is string => Boolean(id)),
                );
                const activeOutput = candidateRunOutputs.find(
                  (o) => !reversedSet.has(o.productionRun.id.toLowerCase()),
                );
                if (activeOutput) {
                  harvestChopAt = activeOutput.productionRun.startedAt;
                  cureCompletedAt = activeOutput.productionRun.completedAt;
                }
              }

              if (!harvestChopAt) {
                const harvestEvent =
                  await prismaTx.canonicalInventoryEvent.findFirst({
                    where: {
                      organizationId,
                      cannabisLotId: lotRow.id,
                      eventType: 'HARVEST_INTAKE',
                    },
                    orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
                  });
                if (harvestEvent) {
                  harvestChopAt = harvestEvent.occurredAt;
                }
              }

              return {
                organization: {
                  id: orgRow.id.toLowerCase(),
                  slug: orgRow.slug,
                  name: orgRow.name,
                  legalEntityName: orgRow.legalEntityName,
                  organizationType: orgRow.organizationType,
                  healthCanadaLicenseNumber: orgRow.healthCanadaLicenseNumber,
                  craBusinessNumberBn15: orgRow.craBusinessNumberBn15,
                  policyConfigJson: orgRow.policyConfigJson,
                },
                lot: {
                  id: lotRow.id.toLowerCase(),
                  organizationId: lotRow.organizationId.toLowerCase(),
                  lotBarcode: lotRow.lotBarcode,
                  strainId: lotRow.strainId.toLowerCase(),
                  strainName: lotRow.strain.name,
                  strainLineage: lotRow.strain.lineage,
                  lotStage: lotRow.lotStage,
                  pathogenStatus: lotRow.pathogenStatus,
                  canopyAreaSqCm: lotRow.canopyAreaSqCm,
                  roomCode: lotRow.roomCode,
                  netMassTenthGrams: lotRow.netMassTenthGrams,
                  flowerMassTenthGrams: lotRow.flowerMassTenthGrams,
                  nonFlowerMassTenthGrams: lotRow.nonFlowerMassTenthGrams,
                  complianceHold: lotRow.complianceHold,
                  labCoaStorageKey: lotRow.labCoaStorageKey,
                  macroPhotoUrls: lotRow.macroPhotoUrls,
                  qapReleasedAt: lotRow.qapReleasedAt,
                  createdAt: lotRow.createdAt,
                },
                latestCoa: latestCoaRow
                  ? {
                      id: latestCoaRow.id.toLowerCase(),
                      organizationId: latestCoaRow.organizationId.toLowerCase(),
                      cannabisLotId: latestCoaRow.cannabisLotId.toLowerCase(),
                      coaStorageKey: latestCoaRow.coaStorageKey,
                      coaCertificateNumber: latestCoaRow.coaCertificateNumber,
                      labName: latestCoaRow.labName,
                      thcPctBps: latestCoaRow.thcPctBps,
                      terpenePctBps: latestCoaRow.terpenePctBps,
                      moisturePctBps: latestCoaRow.moisturePctBps,
                      microbialPass: latestCoaRow.microbialPass,
                      heavyMetalsPass: latestCoaRow.heavyMetalsPass,
                      pesticidesPass: latestCoaRow.pesticidesPass,
                      testedAt: latestCoaRow.testedAt,
                      createdAt: latestCoaRow.createdAt,
                    }
                  : null,
                harvestChopAt,
                cureCompletedAt,
              };
            },
          };

          return fn(txAdapter);
        });
      } catch (err) {
        translateTenantContextError(err);
      }
    },
  };
}

/**
 * Production composition root for the Brockville 3-Room 11-Month Takeover &
 * $600k Buyout Underwriting Scoreboard query service.
 */
export function createBuyoutScoreboardQueryService(options?: {
  readonly prisma?: PrismaClient;
}): BuyoutScoreboardQueryService {
  const repository = createPrismaScoreboardRepository(options);
  return new BuyoutScoreboardQueryService({ repository });
}

/**
 * Production composition root for the 1-click Wholesale Lot Spec Sheet PDF/HTML/SVG service.
 */
export function createLotSpecSheetService(options?: {
  readonly prisma?: PrismaClient;
  readonly publicMediaOrigin?: string;
  readonly storage?: IStoragePort;
  readonly photoLoader?: LotSpecSheetPhotoLoader;
}): LotSpecSheetService {
  const repository = createPrismaScoreboardRepository(options);
  let lazyStorage: IStoragePort | undefined = options?.storage;

  const photoLoader: LotSpecSheetPhotoLoader =
    options?.photoLoader ??
    (async (params) => {
      try {
        if (!lazyStorage) {
          lazyStorage = createStorageService();
        }
        return await lazyStorage.getPublicMediaBytes({
          actor: params.session,
          organizationId: params.organizationId,
          storageKey: params.storageKey,
        });
      } catch {
        return null;
      }
    });

  return new LotSpecSheetService({
    repository,
    publicMediaOrigin: options?.publicMediaOrigin,
    photoLoader,
  });
}
