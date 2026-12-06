import { randomUUID } from 'node:crypto';
import {
  Prisma,
  type CannabisLotStage,
  type CannabisPathogenStatus,
  type PrismaClient,
} from '@prisma/client';
import {
  withTenantTransaction,
  type TenantExecutionContext,
} from '@/infrastructure/db/tenant-transaction';
import type {
  WholesaleOrderLotSnapshot,
  WholesaleShipmentCtlsEventSpec,
} from '@/core/domain';
import type { OrganizationPolicyRecord } from '@/core/config/policy-loader';
import {
  WholesaleOrderError,
  type CreateOrderPersistenceInput,
  type WholesaleOrderLineRecord,
  type WholesaleOrderOrganizationMeta,
  type WholesaleOrderRecord,
  type WholesaleOrdersRepository,
  type WholesaleOrdersTx,
  type WholesalePaymentRecord,
} from './wholesale-orders.contracts';

interface RawLockedLotRow {
  id: string;
  lotBarcode: string;
  strainName: string;
  lotStage: CannabisLotStage;
  pathogenStatus: CannabisPathogenStatus;
  complianceHold: boolean;
  qapReleasedAt: Date | null;
  netMassTenthGrams: bigint | number | string;
  flowerMassTenthGrams: bigint | number | string;
  nonFlowerMassTenthGrams: bigint | number | string;
  discreteUnits: number;
}

function toBigInt(v: bigint | number | string): bigint {
  return typeof v === 'bigint' ? v : BigInt(v);
}

function mapPrismaOrderToRecord(row: {
  id: string;
  organizationId: string;
  orderNumber: string;
  status: WholesaleOrderRecord['status'];
  buyerName: string;
  buyerLicenseNumber: string;
  buyerJurisdiction: string;
  buyerAddress: string | null;
  buyerContactEmail: string | null;
  invoicedAt: Date | null;
  shippedAt: Date | null;
  shippedByUserId: string | null;
  deliveredToPurchaserAt: Date | null;
  voidedAt: Date | null;
  voidReason: string | null;
  subtotalCents: bigint;
  appliedTaxJurisdiction: string;
  appliedTaxRateBps: number;
  taxCents: bigint;
  totalCents: bigint;
  amountPaidCents: bigint;
  manifestPdfStorageKey: string | null;
  manifestPdfSha256Hash: string | null;
  manifestGeneratedAt: Date | null;
  notes: string | null;
  createdByUserId: string;
  version: number;
  createdAt: Date;
  updatedAt: Date;
  lines: ReadonlyArray<{
    id: string;
    organizationId: string;
    wholesaleOrderId: string;
    cannabisLotId: string;
    lineItemKind: WholesaleOrderLineRecord['lineItemKind'];
    quantityTenthGrams: bigint;
    quantityDiscreteUnits: number;
    deductedFlowerMassTenthGrams: bigint;
    deductedNonFlowerMassTenthGrams: bigint;
    unitPriceCents: bigint;
    lineSubtotalCents: bigint;
    lotBarcodeSnapshot: string;
    strainNameSnapshot: string;
    pathogenStatusSnapshot: CannabisPathogenStatus;
    pathogenWarningAcknowledged: boolean;
    createdAt: Date;
  }>;
  payments: ReadonlyArray<{
    id: string;
    organizationId: string;
    wholesaleOrderId: string;
    amountCents: bigint;
    paymentMethod: WholesalePaymentRecord['paymentMethod'];
    referenceNumber: string;
    receivedAt: Date;
    recordedByUserId: string;
    idempotencyKey: string;
    notes: string | null;
    createdAt: Date;
  }>;
}): WholesaleOrderRecord {
  return {
    id: row.id,
    organizationId: row.organizationId,
    orderNumber: row.orderNumber,
    status: row.status,
    buyerName: row.buyerName,
    buyerLicenseNumber: row.buyerLicenseNumber,
    buyerJurisdiction: row.buyerJurisdiction,
    buyerAddress: row.buyerAddress,
    buyerContactEmail: row.buyerContactEmail,
    invoicedAt: row.invoicedAt,
    shippedAt: row.shippedAt,
    shippedByUserId: row.shippedByUserId,
    deliveredToPurchaserAt: row.deliveredToPurchaserAt,
    voidedAt: row.voidedAt,
    voidReason: row.voidReason,
    subtotalCents: row.subtotalCents,
    appliedTaxJurisdiction: row.appliedTaxJurisdiction,
    appliedTaxRateBps: row.appliedTaxRateBps,
    taxCents: row.taxCents,
    totalCents: row.totalCents,
    amountPaidCents: row.amountPaidCents,
    manifestPdfStorageKey: row.manifestPdfStorageKey,
    manifestPdfSha256Hash: row.manifestPdfSha256Hash,
    manifestGeneratedAt: row.manifestGeneratedAt,
    notes: row.notes,
    createdByUserId: row.createdByUserId,
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    lines: row.lines.map((l) => ({ ...l })),
    payments: row.payments.map((p) => ({ ...p })),
  };
}

const ORDER_INCLUDE = {
  lines: { orderBy: [{ createdAt: 'asc' as const }, { id: 'asc' as const }] },
  payments: {
    orderBy: [{ receivedAt: 'asc' as const }, { id: 'asc' as const }],
  },
};

let cachedDefaultPrisma: PrismaClient | undefined;

async function getDefaultPrismaClient(
  override?: PrismaClient,
): Promise<PrismaClient> {
  if (override) return override;
  if (!cachedDefaultPrisma) {
    const { createPrismaClient } = await import('@/infrastructure/db/prisma');
    cachedDefaultPrisma = createPrismaClient();
  }
  return cachedDefaultPrisma;
}

export function createPrismaWholesaleOrdersRepository(options?: {
  readonly prisma?: PrismaClient;
}): WholesaleOrdersRepository {
  return {
    async withTenantTransaction<T>(
      ctx: TenantExecutionContext,
      fn: (tx: WholesaleOrdersTx) => Promise<T>,
    ): Promise<T> {
      const client = await getDefaultPrismaClient(options?.prisma);
      return withTenantTransaction(client, ctx, async (prismaTx) => {
        const txAdapter: WholesaleOrdersTx = {
          async readOrganizationPolicyRecord(
            organizationId: string,
          ): Promise<OrganizationPolicyRecord | null> {
            const org = await prismaTx.organization.findFirst({
              where: { id: organizationId },
              select: {
                id: true,
                slug: true,
                organizationType: true,
                policyConfigJson: true,
              },
            });
            if (!org) return null;
            return {
              organizationId: org.id,
              policyConfigJson: org.policyConfigJson,
            };
          },

          async getOrganizationMeta(
            organizationId: string,
          ): Promise<WholesaleOrderOrganizationMeta | null> {
            return prismaTx.organization.findFirst({
              where: { id: organizationId },
              select: {
                id: true,
                slug: true,
                name: true,
                legalEntityName: true,
                craBusinessNumberBn15: true,
                healthCanadaLicenseNumber: true,
              },
            });
          },

          async listOrders(
            organizationId: string,
          ): Promise<readonly WholesaleOrderRecord[]> {
            const rows = await prismaTx.cannabisWholesaleOrder.findMany({
              where: { organizationId },
              include: ORDER_INCLUDE,
              orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            });
            return rows.map(mapPrismaOrderToRecord);
          },

          async findOrderById(
            organizationId: string,
            orderId: string,
          ): Promise<WholesaleOrderRecord | null> {
            const row = await prismaTx.cannabisWholesaleOrder.findFirst({
              where: { id: orderId, organizationId },
              include: ORDER_INCLUDE,
            });
            return row ? mapPrismaOrderToRecord(row) : null;
          },

          async findOrderByIdForUpdate(
            organizationId: string,
            orderId: string,
          ): Promise<WholesaleOrderRecord | null> {
            const locked = await prismaTx.$queryRaw<Array<{ id: string }>>`
              SELECT o."id"::text AS "id"
              FROM "cannabis"."CannabisWholesaleOrder" o
              WHERE o."organizationId" = ${organizationId}::uuid
                AND o."id" = ${orderId}::uuid
              FOR UPDATE
            `;
            if (locked.length === 0) return null;
            const row = await prismaTx.cannabisWholesaleOrder.findFirst({
              where: { id: orderId, organizationId },
              include: ORDER_INCLUDE,
            });
            return row ? mapPrismaOrderToRecord(row) : null;
          },

          async listEligibleLots(
            organizationId: string,
          ): Promise<readonly WholesaleOrderLotSnapshot[]> {
            const rows = await prismaTx.cannabisLot.findMany({
              where: {
                organizationId,
                complianceHold: false,
                OR: [
                  {
                    lotStage: 'DRIED_FLOWER',
                    qapReleasedAt: { not: null },
                    netMassTenthGrams: { gt: 0n },
                  },
                  {
                    lotStage: { in: ['CLONE_TRAY', 'VEGETATIVE_BATCH'] },
                    pathogenStatus: { not: 'QUARANTINED_POSITIVE' },
                    discreteUnits: { gt: 0 },
                  },
                ],
              },
              include: { strain: { select: { name: true } } },
              orderBy: [{ createdAt: 'desc' }, { lotBarcode: 'asc' }],
            });

            return rows.map((lot) => ({
              id: lot.id,
              lotBarcode: lot.lotBarcode,
              strainName: lot.strain.name,
              lotStage: lot.lotStage,
              pathogenStatus: lot.pathogenStatus,
              complianceHold: lot.complianceHold,
              qapReleasedAt: lot.qapReleasedAt,
              netMassTenthGrams: lot.netMassTenthGrams,
              flowerMassTenthGrams: lot.flowerMassTenthGrams,
              nonFlowerMassTenthGrams: lot.nonFlowerMassTenthGrams,
              discreteUnits: lot.discreteUnits,
            }));
          },

          async lockLotsByIdsForUpdate(
            organizationId: string,
            lotIds: readonly string[],
          ): Promise<ReadonlyMap<string, WholesaleOrderLotSnapshot>> {
            const sortedUniqueIds = [...new Set(lotIds)].sort();
            const map = new Map<string, WholesaleOrderLotSnapshot>();
            if (sortedUniqueIds.length === 0) return map;

            const rows = await prismaTx.$queryRaw<RawLockedLotRow[]>`
              SELECT
                cl."id"::text AS "id",
                cl."lotBarcode" AS "lotBarcode",
                cs."name" AS "strainName",
                cl."lotStage" AS "lotStage",
                cl."pathogenStatus" AS "pathogenStatus",
                cl."complianceHold" AS "complianceHold",
                cl."qapReleasedAt" AS "qapReleasedAt",
                cl."netMassTenthGrams" AS "netMassTenthGrams",
                cl."flowerMassTenthGrams" AS "flowerMassTenthGrams",
                cl."nonFlowerMassTenthGrams" AS "nonFlowerMassTenthGrams",
                cl."discreteUnits" AS "discreteUnits"
              FROM "cannabis"."CannabisLot" cl
              INNER JOIN "cannabis"."CannabisStrain" cs
                ON cs."organizationId" = cl."organizationId"
               AND cs."id" = cl."strainId"
              WHERE cl."organizationId" = ${organizationId}::uuid
                AND cl."id" IN (${Prisma.join(
                  sortedUniqueIds.map((id) => Prisma.sql`${id}::uuid`),
                )})
              ORDER BY cl."id" ASC
              FOR UPDATE OF cl
            `;

            for (const row of rows) {
              map.set(row.id, {
                id: row.id,
                lotBarcode: row.lotBarcode,
                strainName: row.strainName,
                lotStage: row.lotStage,
                pathogenStatus: row.pathogenStatus,
                complianceHold: row.complianceHold,
                qapReleasedAt: row.qapReleasedAt,
                netMassTenthGrams: toBigInt(row.netMassTenthGrams),
                flowerMassTenthGrams: toBigInt(row.flowerMassTenthGrams),
                nonFlowerMassTenthGrams: toBigInt(row.nonFlowerMassTenthGrams),
                discreteUnits: row.discreteUnits,
              });
            }
            return map;
          },

          async generateNextOrderNumber(
            organizationId: string,
            year: number,
          ): Promise<string> {
            const lockKey = `${organizationId}:${year}`;
            await prismaTx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
            const prefix = `B2B-BROCK-${year}-`;
            const existing = await prismaTx.cannabisWholesaleOrder.count({
              where: {
                organizationId,
                orderNumber: { startsWith: prefix },
              },
            });
            const seq = String(existing + 1).padStart(4, '0');
            return `${prefix}${seq}`;
          },

          async createOrderAndDeductLots(
            input: CreateOrderPersistenceInput,
          ): Promise<WholesaleOrderRecord> {
            for (const line of input.lines) {
              await prismaTx.cannabisLot.update({
                where: {
                  organizationId_id: {
                    organizationId: input.organizationId,
                    id: line.cannabisLotId,
                  },
                },
                data: {
                  netMassTenthGrams: line.remainingNetMassTenthGrams,
                  flowerMassTenthGrams: line.remainingFlowerMassTenthGrams,
                  nonFlowerMassTenthGrams: line.remainingNonFlowerMassTenthGrams,
                  discreteUnits: line.remainingDiscreteUnits,
                  version: { increment: 1 },
                },
              });
            }

            const created = await prismaTx.cannabisWholesaleOrder.create({
              data: {
                id: input.id,
                organizationId: input.organizationId,
                orderNumber: input.orderNumber,
                status: input.status,
                buyerName: input.buyerName,
                buyerLicenseNumber: input.buyerLicenseNumber,
                buyerJurisdiction: input.buyerJurisdiction,
                buyerAddress: input.buyerAddress,
                buyerContactEmail: input.buyerContactEmail,
                invoicedAt: input.invoicedAt,
                subtotalCents: input.subtotalCents,
                appliedTaxJurisdiction: input.appliedTaxJurisdiction,
                appliedTaxRateBps: input.appliedTaxRateBps,
                taxCents: input.taxCents,
                totalCents: input.totalCents,
                amountPaidCents: 0n,
                notes: input.notes,
                createdByUserId: input.createdByUserId,
                lines: {
                  create: input.lines.map((line) => ({
                    id: line.id,
                    organizationId: input.organizationId,
                    cannabisLotId: line.cannabisLotId,
                    lineItemKind: line.lineItemKind,
                    quantityTenthGrams: line.quantityTenthGrams,
                    quantityDiscreteUnits: line.quantityDiscreteUnits,
                    deductedFlowerMassTenthGrams:
                      line.deductedFlowerMassTenthGrams,
                    deductedNonFlowerMassTenthGrams:
                      line.deductedNonFlowerMassTenthGrams,
                    unitPriceCents: line.unitPriceCents,
                    lineSubtotalCents: line.lineSubtotalCents,
                    lotBarcodeSnapshot: line.lotBarcodeSnapshot,
                    strainNameSnapshot: line.strainNameSnapshot,
                    pathogenStatusSnapshot: line.pathogenStatusSnapshot,
                    pathogenWarningAcknowledged:
                      line.pathogenWarningAcknowledged,
                  })),
                },
              },
              include: ORDER_INCLUDE,
            });

            return mapPrismaOrderToRecord(created);
          },

          async updateOrderInvoiced(params): Promise<WholesaleOrderRecord> {
            const updated = await prismaTx.cannabisWholesaleOrder.update({
              where: {
                organizationId_id: {
                  organizationId: params.organizationId,
                  id: params.orderId,
                },
              },
              data: {
                status: 'INVOICED',
                invoicedAt: params.invoicedAt,
                version: { increment: 1 },
              },
              include: ORDER_INCLUDE,
            });
            return mapPrismaOrderToRecord(updated);
          },

          async markOrderShippedAndAppendCtls(
            params,
          ): Promise<WholesaleOrderRecord> {
            const updated = await prismaTx.cannabisWholesaleOrder.update({
              where: {
                organizationId_id: {
                  organizationId: params.organizationId,
                  id: params.orderId,
                },
              },
              data: {
                shippedAt: params.shippedAt,
                shippedByUserId: params.shippedByUserId,
                version: { increment: 1 },
              },
              include: ORDER_INCLUDE,
            });

            for (const ev of params.ctlsEvents) {
              await prismaTx.canonicalInventoryEvent.create({
                data: {
                  id: randomUUID(),
                  organizationId: ev.organizationId,
                  cannabisLotId: ev.cannabisLotId,
                  wholesaleOrderId: ev.wholesaleOrderId,
                  eventType: ev.eventType,
                  ctlsReportingCategory: ev.ctlsReportingCategory,
                  netMassTenthGrams: ev.netMassTenthGrams,
                  flowerMassTenthGrams: ev.flowerMassTenthGrams,
                  nonFlowerMassTenthGrams: ev.nonFlowerMassTenthGrams,
                  discreteUnits: ev.discreteUnits,
                  reasonNote: ev.reasonNote,
                  recordedByUserId: ev.recordedByUserId,
                  idempotencyKey: ev.idempotencyKey,
                  occurredAt: ev.occurredAt,
                },
              });
            }

            return mapPrismaOrderToRecord(updated);
          },

          async markOrderDelivered(params): Promise<WholesaleOrderRecord> {
            const updated = await prismaTx.cannabisWholesaleOrder.update({
              where: {
                organizationId_id: {
                  organizationId: params.organizationId,
                  id: params.orderId,
                },
              },
              data: {
                deliveredToPurchaserAt: params.deliveredToPurchaserAt,
                version: { increment: 1 },
              },
              include: ORDER_INCLUDE,
            });
            return mapPrismaOrderToRecord(updated);
          },

          async voidOrderAndRestoreLots(params): Promise<WholesaleOrderRecord> {
            for (const line of params.lines) {
              await prismaTx.cannabisLot.update({
                where: {
                  organizationId_id: {
                    organizationId: params.organizationId,
                    id: line.cannabisLotId,
                  },
                },
                data: {
                  netMassTenthGrams: { increment: line.quantityTenthGrams },
                  flowerMassTenthGrams: {
                    increment: line.deductedFlowerMassTenthGrams,
                  },
                  nonFlowerMassTenthGrams: {
                    increment: line.deductedNonFlowerMassTenthGrams,
                  },
                  discreteUnits: { increment: line.quantityDiscreteUnits },
                  version: { increment: 1 },
                },
              });
            }

            const updated = await prismaTx.cannabisWholesaleOrder.update({
              where: {
                organizationId_id: {
                  organizationId: params.organizationId,
                  id: params.orderId,
                },
              },
              data: {
                status: 'VOIDED',
                voidedAt: params.voidedAt,
                voidReason: params.voidReason,
                version: { increment: 1 },
              },
              include: ORDER_INCLUDE,
            });
            return mapPrismaOrderToRecord(updated);
          },

          async findPaymentByIdempotencyKey(
            organizationId: string,
            idempotencyKey: string,
          ): Promise<WholesalePaymentRecord | null> {
            const row = await prismaTx.cannabisWholesalePayment.findFirst({
              where: { organizationId, idempotencyKey },
            });
            return row ? { ...row } : null;
          },

          async appendPaymentAndUpdateOrder(params): Promise<{
            readonly order: WholesaleOrderRecord;
            readonly payment: WholesalePaymentRecord;
          }> {
            const payment = await prismaTx.cannabisWholesalePayment.create({
              data: {
                id: params.paymentId,
                organizationId: params.organizationId,
                wholesaleOrderId: params.orderId,
                amountCents: params.amountCents,
                paymentMethod: params.paymentMethod,
                referenceNumber: params.referenceNumber,
                receivedAt: params.receivedAt,
                recordedByUserId: params.recordedByUserId,
                idempotencyKey: params.idempotencyKey,
                notes: params.notes,
              },
            });

            const updated = await prismaTx.cannabisWholesaleOrder.update({
              where: {
                organizationId_id: {
                  organizationId: params.organizationId,
                  id: params.orderId,
                },
              },
              data: {
                amountPaidCents: params.nextAmountPaidCents,
                status: params.nextStatus,
                version: { increment: 1 },
              },
              include: ORDER_INCLUDE,
            });

            return {
              order: mapPrismaOrderToRecord(updated),
              payment: { ...payment },
            };
          },

          async updateOrderManifestEvidence(
            params,
          ): Promise<WholesaleOrderRecord> {
            const updated = await prismaTx.cannabisWholesaleOrder.update({
              where: {
                organizationId_id: {
                  organizationId: params.organizationId,
                  id: params.orderId,
                },
              },
              data: {
                manifestPdfStorageKey: params.storageKey,
                manifestPdfSha256Hash: params.sha256Hash,
                manifestGeneratedAt: params.generatedAt,
                version: { increment: 1 },
              },
              include: ORDER_INCLUDE,
            });
            return mapPrismaOrderToRecord(updated);
          },
        };

        return fn(txAdapter);
      });
    },
  };
}
