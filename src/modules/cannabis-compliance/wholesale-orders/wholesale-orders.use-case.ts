import { randomUUID } from 'node:crypto';
import {
  assertWholesaleShipmentLotCompliance,
  buildWholesaleShipmentCtlsEvents,
  computeWholesalePaymentTransition,
  evaluateWholesaleOrderAllocation,
  type WholesaleOrderLotSnapshot,
} from '@/core/domain';
import { JsonPolicyConfigAdapter } from '@/core/config/policy-loader';
import type { IStoragePort } from '@/core/ports/storage.port';
import {
  assertCapability,
  type AuthSessionContext,
} from '@/modules/shared-ops/auth';
import type { TenantExecutionContext } from '@/infrastructure/db/tenant-transaction';
import { generateWholesaleManifestPdfAndHtml } from './manifest-invoice-pdf.generator';
import {
  WholesaleOrderError,
  type ArchivedManifestResult,
  type CreateWholesaleOrderInput,
  type CreateWholesaleOrderResult,
  type EligibleWholesaleLotSummary,
  type GeneratedManifestResult,
  type RecordWholesalePaymentInput,
  type RecordWholesalePaymentResult,
  type WholesaleOrderDto,
  type WholesaleOrderLifecycleAction,
  type WholesaleOrderLineDto,
  type WholesaleOrderRecord,
  type WholesaleOrdersRepository,
  type WholesaleOrdersTx,
  type WholesalePaymentDto,
  type WholesalePaymentRecord,
} from './wholesale-orders.contracts';

function toTenantContext(session: AuthSessionContext): TenantExecutionContext {
  return {
    organizationId: session.activeOrganizationId,
    userId: session.userId,
    role: session.role,
  };
}

function parseBigIntInput(
  value: string | number | bigint | undefined,
  field: string,
): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new WholesaleOrderError(
        'INVALID_INTEGER_AMOUNT',
        `${field} must be a safe integer.`,
        400,
      );
    }
    return BigInt(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^-?\d+$/.test(trimmed)) {
      throw new WholesaleOrderError(
        'INVALID_INTEGER_AMOUNT',
        `${field} must be an integer string.`,
        400,
      );
    }
    return BigInt(trimmed);
  }
  return 0n;
}

function toLineDto(line: WholesaleOrderRecord['lines'][number]): WholesaleOrderLineDto {
  return {
    id: line.id,
    cannabisLotId: line.cannabisLotId,
    lineItemKind: line.lineItemKind,
    quantityTenthGrams: line.quantityTenthGrams.toString(),
    quantityDiscreteUnits: line.quantityDiscreteUnits,
    deductedFlowerMassTenthGrams: line.deductedFlowerMassTenthGrams.toString(),
    deductedNonFlowerMassTenthGrams:
      line.deductedNonFlowerMassTenthGrams.toString(),
    unitPriceCents: line.unitPriceCents.toString(),
    lineSubtotalCents: line.lineSubtotalCents.toString(),
    lotBarcodeSnapshot: line.lotBarcodeSnapshot,
    strainNameSnapshot: line.strainNameSnapshot,
    pathogenStatusSnapshot: line.pathogenStatusSnapshot,
    pathogenWarningAcknowledged: line.pathogenWarningAcknowledged,
    createdAt: line.createdAt.toISOString(),
  };
}

function toPaymentDto(payment: WholesalePaymentRecord): WholesalePaymentDto {
  return {
    id: payment.id,
    amountCents: payment.amountCents.toString(),
    paymentMethod: payment.paymentMethod,
    referenceNumber: payment.referenceNumber,
    receivedAt: payment.receivedAt.toISOString(),
    recordedByUserId: payment.recordedByUserId,
    idempotencyKey: payment.idempotencyKey,
    notes: payment.notes,
    createdAt: payment.createdAt.toISOString(),
  };
}

export function toWholesaleOrderDto(
  order: WholesaleOrderRecord,
): WholesaleOrderDto {
  const outstandingCents =
    order.status === 'VOIDED' ? 0n : order.totalCents - order.amountPaidCents;
  return {
    id: order.id,
    organizationId: order.organizationId,
    orderNumber: order.orderNumber,
    status: order.status,
    buyerName: order.buyerName,
    buyerLicenseNumber: order.buyerLicenseNumber,
    buyerJurisdiction: order.buyerJurisdiction,
    buyerAddress: order.buyerAddress,
    buyerContactEmail: order.buyerContactEmail,
    invoicedAt: order.invoicedAt ? order.invoicedAt.toISOString() : null,
    shippedAt: order.shippedAt ? order.shippedAt.toISOString() : null,
    shippedByUserId: order.shippedByUserId,
    deliveredToPurchaserAt: order.deliveredToPurchaserAt
      ? order.deliveredToPurchaserAt.toISOString()
      : null,
    voidedAt: order.voidedAt ? order.voidedAt.toISOString() : null,
    voidReason: order.voidReason,
    exciseDutyCents: '0',
    subtotalCents: order.subtotalCents.toString(),
    appliedTaxJurisdiction: order.appliedTaxJurisdiction,
    appliedTaxRateBps: order.appliedTaxRateBps,
    taxCents: order.taxCents.toString(),
    totalCents: order.totalCents.toString(),
    amountPaidCents: order.amountPaidCents.toString(),
    outstandingCents: outstandingCents.toString(),
    manifestPdfStorageKey: order.manifestPdfStorageKey,
    manifestPdfSha256Hash: order.manifestPdfSha256Hash,
    manifestGeneratedAt: order.manifestGeneratedAt
      ? order.manifestGeneratedAt.toISOString()
      : null,
    notes: order.notes,
    createdByUserId: order.createdByUserId,
    version: order.version,
    createdAt: order.createdAt.toISOString(),
    updatedAt: order.updatedAt.toISOString(),
    lines: order.lines.map(toLineDto),
    payments: order.payments.map(toPaymentDto),
  };
}

function toEligibleLotSummary(
  lot: WholesaleOrderLotSnapshot,
): EligibleWholesaleLotSummary {
  const eligibleKind =
    lot.lotStage === 'DRIED_FLOWER' ? 'BULK_FLOWER' : 'CLONE';
  return {
    id: lot.id,
    lotBarcode: lot.lotBarcode,
    strainName: lot.strainName,
    lotStage: lot.lotStage,
    pathogenStatus: lot.pathogenStatus,
    complianceHold: lot.complianceHold,
    qapReleasedAt: lot.qapReleasedAt ? lot.qapReleasedAt.toISOString() : null,
    netMassTenthGrams: lot.netMassTenthGrams.toString(),
    flowerMassTenthGrams: lot.flowerMassTenthGrams.toString(),
    nonFlowerMassTenthGrams: lot.nonFlowerMassTenthGrams.toString(),
    discreteUnits: lot.discreteUnits,
    eligibleKind,
    hasNonBlockingPathogenWarning:
      eligibleKind === 'CLONE' &&
      (lot.pathogenStatus === 'UNTESTED' ||
        lot.pathogenStatus === 'PENDING_LAB'),
  };
}

async function loadPolicyInTx(
  tx: WholesaleOrdersTx,
  organizationId: string,
) {
  const adapter = new JsonPolicyConfigAdapter({
    readOrganizationPolicy: (orgId) => tx.readOrganizationPolicyRecord(orgId),
  });
  return adapter.getPolicyForOrg(organizationId);
}

export class WholesaleOrdersService {
  private readonly repository: WholesaleOrdersRepository;
  private readonly storage?: Pick<
    IStoragePort,
    'uploadPrivateEvidence' | 'createPrivateEvidencePresignedUrl'
  >;

  public constructor(deps: {
    readonly repository: WholesaleOrdersRepository;
    readonly storage?: Pick<
      IStoragePort,
      'uploadPrivateEvidence' | 'createPrivateEvidencePresignedUrl'
    >;
  }) {
    this.repository = deps.repository;
    this.storage = deps.storage;
  }

  public async listOrdersAndEligibleLots(session: AuthSessionContext): Promise<{
    readonly orders: readonly WholesaleOrderDto[];
    readonly eligibleLots: readonly EligibleWholesaleLotSummary[];
    readonly appliedGstHstRegistered: boolean;
  }> {
    assertCapability(session, 'CANNABIS-B2B:read');

    return this.repository.withTenantTransaction(
      toTenantContext(session),
      async (tx) => {
        const [orders, lots, policy] = await Promise.all([
          tx.listOrders(session.activeOrganizationId),
          tx.listEligibleLots(session.activeOrganizationId),
          loadPolicyInTx(tx, session.activeOrganizationId),
        ]);

        return {
          orders: orders.map(toWholesaleOrderDto),
          eligibleLots: lots.map(toEligibleLotSummary),
          appliedGstHstRegistered:
            policy.domesticTaxPolicy.isGstHstRegistered === true,
        };
      },
    );
  }

  public async getOrder(
    session: AuthSessionContext,
    orderId: string,
  ): Promise<WholesaleOrderDto> {
    assertCapability(session, 'CANNABIS-B2B:read');

    return this.repository.withTenantTransaction(
      toTenantContext(session),
      async (tx) => {
        const order = await tx.findOrderById(session.activeOrganizationId, orderId);
        if (!order) {
          throw new WholesaleOrderError(
            'WHOLESALE_ORDER_NOT_FOUND',
            `Wholesale order "${orderId}" not found.`,
            404,
          );
        }
        return toWholesaleOrderDto(order);
      },
    );
  }

  public async createOrder(
    session: AuthSessionContext,
    input: CreateWholesaleOrderInput,
  ): Promise<CreateWholesaleOrderResult> {
    assertCapability(session, 'CANNABIS-B2B:manage');

    const normalizedLines = input.lines.map((line) => ({
      cannabisLotId: line.cannabisLotId,
      lineItemKind: line.lineItemKind,
      quantityTenthGrams:
        line.lineItemKind === 'BULK_FLOWER'
          ? parseBigIntInput(line.quantityTenthGrams, 'quantityTenthGrams')
          : 0n,
      quantityDiscreteUnits:
        line.lineItemKind === 'CLONE' ? Number(line.quantityDiscreteUnits ?? 0) : 0,
      unitPriceCents: parseBigIntInput(line.unitPriceCents, 'unitPriceCents'),
      pathogenWarningAcknowledged: Boolean(line.pathogenWarningAcknowledged),
    }));

    return this.repository.withTenantTransaction(
      toTenantContext(session),
      async (tx) => {
        const lotIds = normalizedLines.map((l) => l.cannabisLotId);
        const [lotsById, policy] = await Promise.all([
          tx.lockLotsByIdsForUpdate(session.activeOrganizationId, lotIds),
          loadPolicyInTx(tx, session.activeOrganizationId),
        ]);

        const evaluated = evaluateWholesaleOrderAllocation(
          {
            buyerName: input.buyerName,
            buyerLicenseNumber: input.buyerLicenseNumber,
            buyerJurisdiction: input.buyerJurisdiction,
            lines: normalizedLines,
          },
          lotsById,
          policy,
        );

        const now = new Date();
        const orderNumber = await tx.generateNextOrderNumber(
          session.activeOrganizationId,
          now.getUTCFullYear(),
        );
        const issueImmediately = input.issueInvoiceImmediately === true;

        const created = await tx.createOrderAndDeductLots({
          id: randomUUID(),
          organizationId: session.activeOrganizationId,
          orderNumber,
          status: issueImmediately ? 'INVOICED' : 'DRAFT',
          buyerName: evaluated.buyerName,
          buyerLicenseNumber: evaluated.buyerLicenseNumber,
          buyerJurisdiction: evaluated.buyerJurisdiction,
          buyerAddress: input.buyerAddress?.trim() || null,
          buyerContactEmail: input.buyerContactEmail?.trim() || null,
          invoicedAt: issueImmediately ? now : null,
          subtotalCents: evaluated.subtotalCents,
          appliedTaxJurisdiction: evaluated.appliedTaxJurisdiction,
          appliedTaxRateBps: evaluated.appliedTaxRateBps,
          taxCents: evaluated.taxCents,
          totalCents: evaluated.totalCents,
          notes: input.notes?.trim() || null,
          createdByUserId: session.userId,
          lines: evaluated.lines.map((line) => ({
            id: randomUUID(),
            ...line,
          })),
        });

        return {
          order: toWholesaleOrderDto(created),
          pathogenWarnings: evaluated.pathogenWarnings,
        };
      },
    );
  }

  public async transitionOrderLifecycle(
    session: AuthSessionContext,
    orderId: string,
    payload: WholesaleOrderLifecycleAction,
  ): Promise<WholesaleOrderDto> {
    assertCapability(session, 'CANNABIS-B2B:manage');

    return this.repository.withTenantTransaction(
      toTenantContext(session),
      async (tx) => {
        const order = await tx.findOrderByIdForUpdate(
          session.activeOrganizationId,
          orderId,
        );
        if (!order) {
          throw new WholesaleOrderError(
            'WHOLESALE_ORDER_NOT_FOUND',
            `Wholesale order "${orderId}" not found.`,
            404,
          );
        }

        if (payload.action === 'ISSUE_INVOICE') {
          if (order.status !== 'DRAFT') {
            throw new WholesaleOrderError(
              'WHOLESALE_INVALID_TRANSITION',
              `Only DRAFT orders can be invoiced (current status: ${order.status}).`,
              422,
            );
          }
          const updated = await tx.updateOrderInvoiced({
            organizationId: session.activeOrganizationId,
            orderId: order.id,
            invoicedAt: payload.invoicedAt ?? new Date(),
          });
          return toWholesaleOrderDto(updated);
        }

        if (payload.action === 'MARK_SHIPPED') {
          if (
            order.status !== 'INVOICED' &&
            order.status !== 'PARTIAL' &&
            order.status !== 'PAID'
          ) {
            throw new WholesaleOrderError(
              'WHOLESALE_INVALID_TRANSITION',
              `Order must be INVOICED, PARTIAL, or PAID before marking shipped (current status: ${order.status}).`,
              422,
            );
          }
          if (order.shippedAt !== null) {
            throw new WholesaleOrderError(
              'WHOLESALE_INVALID_TRANSITION',
              `Order ${order.orderNumber} was already shipped on ${order.shippedAt.toISOString()}.`,
              422,
            );
          }

          // Re-verify live lot compliance (holds, QAP/CoA revocation, pathogen quarantine) under FOR UPDATE
          const lotIds = order.lines.map((l) => l.cannabisLotId);
          const lockedLots = await tx.lockLotsByIdsForUpdate(
            session.activeOrganizationId,
            lotIds,
          );
          assertWholesaleShipmentLotCompliance(order.lines, lockedLots);

          const shippedAt = payload.shippedAt ?? new Date();
          const ctlsEvents = buildWholesaleShipmentCtlsEvents(
            order,
            order.lines,
            shippedAt,
            session.userId,
          );

          const updated = await tx.markOrderShippedAndAppendCtls({
            organizationId: session.activeOrganizationId,
            orderId: order.id,
            shippedAt,
            shippedByUserId: session.userId,
            ctlsEvents,
          });
          return toWholesaleOrderDto(updated);
        }

        if (payload.action === 'MARK_DELIVERED') {
          if (order.status === 'VOIDED' || order.status === 'DRAFT') {
            throw new WholesaleOrderError(
              'WHOLESALE_INVALID_TRANSITION',
              `Cannot mark delivery on order in status ${order.status}.`,
              422,
            );
          }
          if (order.shippedAt === null) {
            throw new WholesaleOrderError(
              'WHOLESALE_INVALID_TRANSITION',
              'Order must be marked shipped before recording buyer delivery.',
              422,
            );
          }
          if (order.deliveredToPurchaserAt !== null) {
            throw new WholesaleOrderError(
              'WHOLESALE_INVALID_TRANSITION',
              'Order delivery has already been recorded.',
              422,
            );
          }
          const deliveredAt = payload.deliveredToPurchaserAt ?? new Date();
          if (deliveredAt < order.shippedAt) {
            throw new WholesaleOrderError(
              'WHOLESALE_INVALID_TRANSITION',
              'deliveredToPurchaserAt cannot precede shippedAt.',
              422,
            );
          }
          const updated = await tx.markOrderDelivered({
            organizationId: session.activeOrganizationId,
            orderId: order.id,
            deliveredToPurchaserAt: deliveredAt,
          });
          return toWholesaleOrderDto(updated);
        }

        // VOID
        if (order.status === 'VOIDED') {
          throw new WholesaleOrderError(
            'WHOLESALE_INVALID_TRANSITION',
            'Order is already VOIDED.',
            422,
          );
        }
        if (order.shippedAt !== null) {
          throw new WholesaleOrderError(
            'WHOLESALE_INVALID_TRANSITION',
            'Cannot void an order after physical dispatch (shippedAt) has been recorded.',
            422,
          );
        }
        if (order.amountPaidCents > 0n) {
          throw new WholesaleOrderError(
            'WHOLESALE_INVALID_TRANSITION',
            'Cannot void an order with recorded A/R payments.',
            422,
          );
        }
        const voidReason = payload.voidReason.trim();
        if (voidReason.length < 5) {
          throw new WholesaleOrderError(
            'WHOLESALE_VOID_REASON_REQUIRED',
            'A voidReason of at least 5 characters is required.',
            422,
          );
        }

        await tx.lockLotsByIdsForUpdate(
          session.activeOrganizationId,
          order.lines.map((l) => l.cannabisLotId),
        );

        const voided = await tx.voidOrderAndRestoreLots({
          organizationId: session.activeOrganizationId,
          orderId: order.id,
          voidedAt: payload.voidedAt ?? new Date(),
          voidReason,
          lines: order.lines,
        });
        return toWholesaleOrderDto(voided);
      },
    );
  }

  public async recordPayment(
    session: AuthSessionContext,
    orderId: string,
    input: RecordWholesalePaymentInput,
  ): Promise<RecordWholesalePaymentResult> {
    assertCapability(session, 'CANNABIS-B2B:record-payment');

    const referenceNumber = input.referenceNumber.trim();
    if (referenceNumber.length === 0) {
      throw new WholesaleOrderError(
        'WHOLESALE_PAYMENT_INVALID',
        'Payment referenceNumber is required.',
        400,
      );
    }
    const idempotencyKey = input.idempotencyKey.trim();
    if (idempotencyKey.length === 0) {
      throw new WholesaleOrderError(
        'WHOLESALE_PAYMENT_INVALID',
        'Payment idempotencyKey is required.',
        400,
      );
    }

    const amountCents = parseBigIntInput(input.amountCents, 'amountCents');

    return this.repository.withTenantTransaction(
      toTenantContext(session),
      async (tx) => {
        const existingPayment = await tx.findPaymentByIdempotencyKey(
          session.activeOrganizationId,
          idempotencyKey,
        );
        if (existingPayment) {
          if (existingPayment.wholesaleOrderId !== orderId) {
            throw new WholesaleOrderError(
              'IDEMPOTENCY_KEY_CONFLICT',
              'Idempotency key is already associated with a different wholesale order.',
              409,
            );
          }
          const order = await tx.findOrderById(
            session.activeOrganizationId,
            existingPayment.wholesaleOrderId,
          );
          if (!order) {
            throw new WholesaleOrderError(
              'WHOLESALE_ORDER_NOT_FOUND',
              'Order not found for idempotent payment.',
              404,
            );
          }
          return {
            order: toWholesaleOrderDto(order),
            payment: toPaymentDto(existingPayment),
            idempotentReplay: true,
          };
        }

        const order = await tx.findOrderByIdForUpdate(
          session.activeOrganizationId,
          orderId,
        );
        if (!order) {
          throw new WholesaleOrderError(
            'WHOLESALE_ORDER_NOT_FOUND',
            `Wholesale order "${orderId}" not found.`,
            404,
          );
        }

        const transition = computeWholesalePaymentTransition(
          order,
          amountCents,
        );

        const result = await tx.appendPaymentAndUpdateOrder({
          organizationId: session.activeOrganizationId,
          orderId: order.id,
          paymentId: randomUUID(),
          amountCents,
          paymentMethod: input.paymentMethod,
          referenceNumber,
          receivedAt: input.receivedAt ?? new Date(),
          recordedByUserId: session.userId,
          idempotencyKey,
          notes: input.notes?.trim() || null,
          nextAmountPaidCents: transition.nextAmountPaidCents,
          nextStatus: transition.nextStatus,
        });

        return {
          order: toWholesaleOrderDto(result.order),
          payment: toPaymentDto(result.payment),
          idempotentReplay: false,
        };
      },
    );
  }

  public async generateManifest(
    session: AuthSessionContext,
    orderId: string,
  ): Promise<GeneratedManifestResult> {
    assertCapability(session, 'CANNABIS-B2B:read');

    return this.repository.withTenantTransaction(
      toTenantContext(session),
      async (tx) => {
        const [order, orgMeta] = await Promise.all([
          tx.findOrderById(session.activeOrganizationId, orderId),
          tx.getOrganizationMeta(session.activeOrganizationId),
        ]);
        if (!order) {
          throw new WholesaleOrderError(
            'WHOLESALE_ORDER_NOT_FOUND',
            `Wholesale order "${orderId}" not found.`,
            404,
          );
        }
        if (!orgMeta) {
          throw new WholesaleOrderError(
            'ORGANIZATION_NOT_FOUND',
            'Active organization metadata not found.',
            404,
          );
        }

        const generated = generateWholesaleManifestPdfAndHtml(order, orgMeta);
        return {
          orderId: order.id,
          orderNumber: order.orderNumber,
          filename: generated.filename,
          pdfBytes: generated.pdfBytes,
          html: generated.html,
        };
      },
    );
  }

  public async archiveManifestToR2(
    session: AuthSessionContext,
    orderId: string,
  ): Promise<ArchivedManifestResult> {
    assertCapability(session, 'CANNABIS-B2B:manage');

    if (!this.storage) {
      throw new WholesaleOrderError(
        'STORAGE_NOT_CONFIGURED',
        'Private evidence storage port is not configured.',
        500,
      );
    }

    const { order, orgMeta } = await this.repository.withTenantTransaction(
      toTenantContext(session),
      async (tx) => {
        const [foundOrder, foundOrg] = await Promise.all([
          tx.findOrderById(session.activeOrganizationId, orderId),
          tx.getOrganizationMeta(session.activeOrganizationId),
        ]);
        if (!foundOrder) {
          throw new WholesaleOrderError(
            'WHOLESALE_ORDER_NOT_FOUND',
            `Wholesale order "${orderId}" not found.`,
            404,
          );
        }
        if (!foundOrg) {
          throw new WholesaleOrderError(
            'ORGANIZATION_NOT_FOUND',
            'Active organization metadata not found.',
            404,
          );
        }
        return { order: foundOrder, orgMeta: foundOrg };
      },
    );

    const generated = generateWholesaleManifestPdfAndHtml(order, orgMeta);
    const uploaded = await this.storage.uploadPrivateEvidence({
      actor: session,
      organizationId: session.activeOrganizationId,
      evidence: generated.pdfBytes,
      contentType: 'application/pdf',
      auditContext: {
        correlationId: order.id,
      },
    });

    const updatedOrder = await this.repository.withTenantTransaction(
      toTenantContext(session),
      async (tx) =>
        tx.updateOrderManifestEvidence({
          organizationId: session.activeOrganizationId,
          orderId: order.id,
          storageKey: uploaded.storageKey,
          sha256Hash: uploaded.sha256Hash,
          generatedAt: new Date(),
        }),
    );

    const presignedUrl = await this.storage.createPrivateEvidencePresignedUrl({
      actor: session,
      organizationId: session.activeOrganizationId,
      storageKey: uploaded.storageKey,
    });

    return {
      order: toWholesaleOrderDto(updatedOrder),
      storageKey: uploaded.storageKey,
      sha256Hash: uploaded.sha256Hash,
      presignedUrl,
    };
  }

  public async getArchivedManifestPresignedUrl(
    session: AuthSessionContext,
    orderId: string,
  ): Promise<{ readonly presignedUrl: string; readonly storageKey: string }> {
    assertCapability(session, 'CANNABIS-B2B:read');

    if (!this.storage) {
      throw new WholesaleOrderError(
        'STORAGE_NOT_CONFIGURED',
        'Private evidence storage port is not configured.',
        500,
      );
    }

    const order = await this.repository.withTenantTransaction(
      toTenantContext(session),
      async (tx) => tx.findOrderById(session.activeOrganizationId, orderId),
    );
    if (!order) {
      throw new WholesaleOrderError(
        'WHOLESALE_ORDER_NOT_FOUND',
        `Wholesale order "${orderId}" not found.`,
        404,
      );
    }
    if (!order.manifestPdfStorageKey) {
      throw new WholesaleOrderError(
        'MANIFEST_NOT_ARCHIVED',
        `Order ${order.orderNumber} does not have an archived R2 manifest PDF yet.`,
        404,
      );
    }

    const presignedUrl = await this.storage.createPrivateEvidencePresignedUrl({
      actor: session,
      organizationId: session.activeOrganizationId,
      storageKey: order.manifestPdfStorageKey,
    });

    return {
      presignedUrl,
      storageKey: order.manifestPdfStorageKey,
    };
  }
}
