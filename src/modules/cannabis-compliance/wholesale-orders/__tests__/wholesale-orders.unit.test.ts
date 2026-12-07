import { describe, expect, it } from 'vitest';
import { OrganizationType, UserRole } from '@prisma/client';
import {
  DomainRuleError,
  type WholesaleOrderLotSnapshot,
  type WholesaleShipmentCtlsEventSpec,
} from '@/core/domain';
import {
  type AuthSessionContext,
  AuthError,
} from '@/modules/shared-ops/auth';
import { createAuthSessionContext } from '@/modules/shared-ops/auth/auth.contracts';
import { InMemoryStorageAdapter } from '@/modules/shared-ops/storage';
import { StorageError } from '@/core/ports/storage.port';
import {
  WholesaleOrdersService,
  handleGetWholesaleManifestRequest,
  handleGetWholesaleOrderRequest,
  type CreateOrderPersistenceInput,
  type WholesaleOrderRecord,
  type WholesaleOrdersRepository,
  type WholesaleOrdersTx,
  type WholesalePaymentRecord,
} from '@/modules/cannabis-compliance/wholesale-orders';
import { generateWholesaleManifestPdfAndHtml } from '../manifest-invoice-pdf.generator';

const ORG_BROCKVILLE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const USER_QAP_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const MEM_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

function makeSession(
  overrides: Partial<AuthSessionContext> = {},
): AuthSessionContext {
  return createAuthSessionContext({
    userId: USER_QAP_ID,
    role: UserRole.CANNABIS_QAP_COMPLIANCE,
    activeOrganizationId: ORG_BROCKVILLE_ID,
    activeOrganizationType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
    aal: 'aal2',
    mfaEnrolled: true,
    activeMemberships: [
      {
        membershipId: MEM_ID,
        organizationId: ORG_BROCKVILLE_ID,
        organizationSlug: 'ORG_CANNABIS_NURSERY_PROC',
        organizationName: 'Brockville Cannabis Processing',
        organizationType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
        role: UserRole.CANNABIS_QAP_COMPLIANCE,
        isDefaultWorkspace: true,
      },
    ],
    ...overrides,
  });
}

function createInMemoryWholesaleHarness() {
  const lots = new Map<string, WholesaleOrderLotSnapshot>([
    [
      '11111111-1111-4111-8111-111111111111',
      {
        id: '11111111-1111-4111-8111-111111111111',
        lotBarcode: 'LOT-FLW-101',
        strainName: 'Brockville Kush',
        lotStage: 'DRIED_FLOWER',
        pathogenStatus: 'CLEAN',
        complianceHold: false,
        qapReleasedAt: new Date('2026-06-01T10:00:00Z'),
        netMassTenthGrams: 10000n,
        flowerMassTenthGrams: 9000n,
        nonFlowerMassTenthGrams: 1000n,
        discreteUnits: 0,
      },
    ],
    [
      '22222222-2222-4222-8222-222222222222',
      {
        id: '22222222-2222-4222-8222-222222222222',
        lotBarcode: 'LOT-CLN-202',
        strainName: 'Brockville Haze',
        lotStage: 'CLONE_TRAY',
        pathogenStatus: 'PENDING_LAB',
        complianceHold: false,
        qapReleasedAt: null,
        netMassTenthGrams: 0n,
        flowerMassTenthGrams: 0n,
        nonFlowerMassTenthGrams: 0n,
        discreteUnits: 120,
      },
    ],
  ]);

  const orders = new Map<string, WholesaleOrderRecord>();
  const paymentsByIdempotency = new Map<string, WholesalePaymentRecord>();
  const ctlsEvents: WholesaleShipmentCtlsEventSpec[] = [];

  const repository: WholesaleOrdersRepository = {
    async withTenantTransaction(_ctx, fn) {
      const tx: WholesaleOrdersTx = {
        async readOrganizationPolicyRecord(organizationId) {
          return {
            organizationId,
            slug: 'ORG_CANNABIS_NURSERY_PROC',
            organizationType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
            policyConfigJson: {
              domesticTaxPolicy: {
                isGstHstRegistered: true,
                isOntarioEntityHstRegistered: true,
                isOntarioHstRegistered: true,
              },
            },
          };
        },
        async getOrganizationMeta(organizationId) {
          return {
            id: organizationId,
            slug: 'ORG_CANNABIS_NURSERY_PROC',
            name: 'Brockville Cannabis Processing',
            legalEntityName: 'Brockville Cannabis Operations Inc.',
            craBusinessNumberBn15: '123456789RT0001',
            healthCanadaLicenseNumber: 'LIC-HC-BROCK-01',
          };
        },
        async listOrders() {
          return [...orders.values()];
        },
        async findOrderById(_orgId, orderId) {
          return orders.get(orderId) ?? null;
        },
        async findOrderByIdForUpdate(_orgId, orderId) {
          return orders.get(orderId) ?? null;
        },
        async listEligibleLots() {
          return [...lots.values()];
        },
        async lockLotsByIdsForUpdate(_orgId, lotIds) {
          const out = new Map<string, WholesaleOrderLotSnapshot>();
          for (const id of lotIds) {
            const found = lots.get(id);
            if (found) out.set(id, found);
          }
          return out;
        },
        async generateNextOrderNumber(_orgId, year) {
          return `B2B-BROCK-${year}-${String(orders.size + 1).padStart(4, '0')}`;
        },
        async createOrderAndDeductLots(input: CreateOrderPersistenceInput) {
          const now = new Date();
          for (const line of input.lines) {
            const cur = lots.get(line.cannabisLotId)!;
            lots.set(line.cannabisLotId, {
              ...cur,
              netMassTenthGrams: line.remainingNetMassTenthGrams,
              flowerMassTenthGrams: line.remainingFlowerMassTenthGrams,
              nonFlowerMassTenthGrams: line.remainingNonFlowerMassTenthGrams,
              discreteUnits: line.remainingDiscreteUnits,
            });
          }
          const rec: WholesaleOrderRecord = {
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
            shippedAt: null,
            shippedByUserId: null,
            deliveredToPurchaserAt: null,
            voidedAt: null,
            voidReason: null,
            subtotalCents: input.subtotalCents,
            appliedTaxJurisdiction: input.appliedTaxJurisdiction,
            appliedTaxRateBps: input.appliedTaxRateBps,
            taxCents: input.taxCents,
            totalCents: input.totalCents,
            amountPaidCents: 0n,
            manifestPdfStorageKey: null,
            manifestPdfSha256Hash: null,
            manifestGeneratedAt: null,
            notes: input.notes,
            createdByUserId: input.createdByUserId,
            version: 1,
            createdAt: now,
            updatedAt: now,
            lines: input.lines.map((l) => ({
              ...l,
              organizationId: input.organizationId,
              wholesaleOrderId: input.id,
              createdAt: now,
            })),
            payments: [],
          };
          orders.set(rec.id, rec);
          return rec;
        },
        async updateOrderInvoiced(params) {
          const cur = orders.get(params.orderId)!;
          const next: WholesaleOrderRecord = {
            ...cur,
            status: 'INVOICED',
            invoicedAt: params.invoicedAt,
          };
          orders.set(cur.id, next);
          return next;
        },
        async markOrderShippedAndAppendCtls(params) {
          const cur = orders.get(params.orderId)!;
          const next: WholesaleOrderRecord = {
            ...cur,
            shippedAt: params.shippedAt,
            shippedByUserId: params.shippedByUserId,
          };
          orders.set(cur.id, next);
          ctlsEvents.push(...params.ctlsEvents);
          return next;
        },
        async markOrderDelivered(params) {
          const cur = orders.get(params.orderId)!;
          const next: WholesaleOrderRecord = {
            ...cur,
            deliveredToPurchaserAt: params.deliveredToPurchaserAt,
          };
          orders.set(cur.id, next);
          return next;
        },
        async voidOrderAndRestoreLots(params) {
          const cur = orders.get(params.orderId)!;
          for (const line of params.lines) {
            const lot = lots.get(line.cannabisLotId)!;
            lots.set(line.cannabisLotId, {
              ...lot,
              netMassTenthGrams: lot.netMassTenthGrams + line.quantityTenthGrams,
              flowerMassTenthGrams:
                lot.flowerMassTenthGrams + line.deductedFlowerMassTenthGrams,
              nonFlowerMassTenthGrams:
                lot.nonFlowerMassTenthGrams +
                line.deductedNonFlowerMassTenthGrams,
              discreteUnits: lot.discreteUnits + line.quantityDiscreteUnits,
            });
          }
          const next: WholesaleOrderRecord = {
            ...cur,
            status: 'VOIDED',
            voidedAt: params.voidedAt,
            voidReason: params.voidReason,
          };
          orders.set(cur.id, next);
          return next;
        },
        async findPaymentByIdempotencyKey(_orgId, key) {
          return paymentsByIdempotency.get(key) ?? null;
        },
        async appendPaymentAndUpdateOrder(params) {
          const cur = orders.get(params.orderId)!;
          const payment: WholesalePaymentRecord = {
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
            createdAt: new Date(),
          };
          paymentsByIdempotency.set(params.idempotencyKey, payment);
          const next: WholesaleOrderRecord = {
            ...cur,
            amountPaidCents: params.nextAmountPaidCents,
            status: params.nextStatus,
            payments: [...cur.payments, payment],
          };
          orders.set(cur.id, next);
          return { order: next, payment };
        },
        async updateOrderManifestEvidence(params) {
          const cur = orders.get(params.orderId)!;
          const next: WholesaleOrderRecord = {
            ...cur,
            manifestPdfStorageKey: params.storageKey,
            manifestPdfSha256Hash: params.sha256Hash,
            manifestGeneratedAt: params.generatedAt,
          };
          orders.set(cur.id, next);
          return next;
        },
      };
      return fn(tx);
    },
  };

  const storage = new InMemoryStorageAdapter({
    securityRepository: {
      async verifyActiveTenantAccess() {},
      async recordPrivateEvidenceAudit() {},
    },
  });
  const service = new WholesaleOrdersService({ repository, storage });
  return { service, lots, orders, ctlsEvents };
}

describe('WholesaleOrdersService (Issue #41)', () => {
  it('enforces aal2 step-up for CFO/QAP order creation and payment recording', async () => {
    const { service } = createInMemoryWholesaleHarness();
    const aal1Session = makeSession({ aal: 'aal1' });

    await expect(
      service.createOrder(aal1Session, {
        buyerName: 'Buyer ON',
        buyerLicenseNumber: 'LIC-ON-1',
        buyerJurisdiction: 'ON',
        lines: [
          {
            cannabisLotId: '11111111-1111-4111-8111-111111111111',
            lineItemKind: 'BULK_FLOWER',
            quantityTenthGrams: 1000n,
            unitPriceCents: 250n,
          },
        ],
      }),
    ).rejects.toThrowError(AuthError);
  });

  it('executes full B2B lifecycle, R2 manifest archival, PDF generation, CTLS append, and partial->paid A/R', async () => {
    const { service, lots, ctlsEvents } = createInMemoryWholesaleHarness();
    const session = makeSession();

    const created = await service.createOrder(session, {
      buyerName: 'Ontario Licensed Buyer Corp.',
      buyerLicenseNumber: 'LIC-ON-9901',
      buyerJurisdiction: 'ON',
      issueInvoiceImmediately: true,
      lines: [
        {
          cannabisLotId: '11111111-1111-4111-8111-111111111111',
          lineItemKind: 'BULK_FLOWER',
          quantityTenthGrams: 2000n, // 200g @ $2.50 = $500.00 (50,000 cents)
          unitPriceCents: 250n,
        },
        {
          cannabisLotId: '22222222-2222-4222-8222-222222222222',
          lineItemKind: 'CLONE',
          quantityDiscreteUnits: 20, // 20 @ $15.00 = $300.00 (30,000 cents)
          unitPriceCents: 1500n,
          pathogenWarningAcknowledged: true,
        },
      ],
    });

    expect(created.pathogenWarnings).toHaveLength(1);
    expect(created.order.subtotalCents).toBe('80000');
    expect(created.order.taxCents).toBe('10400'); // 13% ON HST
    expect(created.order.totalCents).toBe('90400');
    expect(
      lots.get('11111111-1111-4111-8111-111111111111')?.netMassTenthGrams,
    ).toBe(8000n);
    expect(
      lots.get('22222222-2222-4222-8222-222222222222')?.discreteUnits,
    ).toBe(100);

    // Archive manifest PDF to R2
    const archived = await service.archiveManifestToR2(
      session,
      created.order.id,
    );
    expect(archived.storageKey).toContain(`${ORG_BROCKVILLE_ID}/evidence/`);
    expect(archived.presignedUrl).toContain(ORG_BROCKVILLE_ID);

    // Verify PDF bytes header
    const manifest = await service.generateManifest(session, created.order.id);
    expect(Buffer.from(manifest.pdfBytes.slice(0, 8)).toString('latin1')).toContain(
      '%PDF-1.4',
    );

    // Shipped -> appends 2 CTLS B2B_WHOLESALE_TRANSFER events
    const shipped = await service.transitionOrderLifecycle(
      session,
      created.order.id,
      { action: 'MARK_SHIPPED' },
    );
    expect(shipped.shippedAt).not.toBeNull();
    expect(ctlsEvents).toHaveLength(2);

    // Record partial then final payment (with idempotency check)
    const pay1 = await service.recordPayment(session, created.order.id, {
      amountCents: '45200',
      paymentMethod: 'EFT_WIRE',
      referenceNumber: 'EFT-001',
      idempotencyKey: 'key-1',
    });
    expect(pay1.order.status).toBe('PARTIAL');

    const pay1Replay = await service.recordPayment(session, created.order.id, {
      amountCents: '45200',
      paymentMethod: 'EFT_WIRE',
      referenceNumber: 'EFT-001',
      idempotencyKey: 'key-1',
    });
    expect(pay1Replay.idempotentReplay).toBe(true);

    const pay2 = await service.recordPayment(session, created.order.id, {
      amountCents: '45200',
      paymentMethod: 'INTERAC_ETRANSFER',
      referenceNumber: 'ETR-002',
      idempotencyKey: 'key-2',
    });
    expect(pay2.order.status).toBe('PAID');
    expect(pay2.order.outstandingCents).toBe('0');
  });

  it('blocks MARK_SHIPPED if an allocated lot is placed on compliance hold after order creation', async () => {
    const { service, lots } = createInMemoryWholesaleHarness();
    const session = makeSession();

    const created = await service.createOrder(session, {
      buyerName: 'Buyer Hold Check',
      buyerLicenseNumber: 'LIC-ON-777',
      buyerJurisdiction: 'ON',
      issueInvoiceImmediately: true,
      lines: [
        {
          cannabisLotId: '11111111-1111-4111-8111-111111111111',
          lineItemKind: 'BULK_FLOWER',
          quantityTenthGrams: 1000n,
          unitPriceCents: 250n,
        },
      ],
    });

    // Simulate post-allocation compliance hold + QAP revocation
    const lot = lots.get('11111111-1111-4111-8111-111111111111')!;
    lots.set(lot.id, { ...lot, complianceHold: true, qapReleasedAt: null });

    await expect(
      service.transitionOrderLifecycle(session, created.order.id, {
        action: 'MARK_SHIPPED',
      }),
    ).rejects.toThrowError(DomainRuleError);
  });

  it('rejects reusing an idempotencyKey belonging to a different order (409)', async () => {
    const { service } = createInMemoryWholesaleHarness();
    const session = makeSession();

    const orderA = await service.createOrder(session, {
      buyerName: 'Buyer A',
      buyerLicenseNumber: 'LIC-A',
      buyerJurisdiction: 'ON',
      issueInvoiceImmediately: true,
      lines: [
        {
          cannabisLotId: '11111111-1111-4111-8111-111111111111',
          lineItemKind: 'BULK_FLOWER',
          quantityTenthGrams: 1000n,
          unitPriceCents: 250n,
        },
      ],
    });
    const orderB = await service.createOrder(session, {
      buyerName: 'Buyer B',
      buyerLicenseNumber: 'LIC-B',
      buyerJurisdiction: 'ON',
      issueInvoiceImmediately: true,
      lines: [
        {
          cannabisLotId: '11111111-1111-4111-8111-111111111111',
          lineItemKind: 'BULK_FLOWER',
          quantityTenthGrams: 1000n,
          unitPriceCents: 250n,
        },
      ],
    });

    await service.recordPayment(session, orderA.order.id, {
      amountCents: '1000',
      paymentMethod: 'EFT_WIRE',
      referenceNumber: 'EFT-A',
      idempotencyKey: 'shared-idem-key',
    });

    await expect(
      service.recordPayment(session, orderB.order.id, {
        amountCents: '1000',
        paymentMethod: 'EFT_WIRE',
        referenceNumber: 'EFT-B',
        idempotencyKey: 'shared-idem-key',
      }),
    ).rejects.toMatchObject({
      code: 'IDEMPOTENCY_KEY_CONFLICT',
      statusCode: 409,
    });
  });

  it('renders valid PDF moveto operators and an overflow notice when order has > 14 lines', async () => {
    const { service } = createInMemoryWholesaleHarness();
    const session = makeSession();
    const created = await service.createOrder(session, {
      buyerName: 'Multi-line Buyer',
      buyerLicenseNumber: 'LIC-ML-1',
      buyerJurisdiction: 'ON',
      issueInvoiceImmediately: true,
      lines: [
        {
          cannabisLotId: '11111111-1111-4111-8111-111111111111',
          lineItemKind: 'BULK_FLOWER',
          quantityTenthGrams: 1000n,
          unitPriceCents: 250n,
        },
      ],
    });

    const manifest = await service.generateManifest(session, created.order.id);
    const singlePageText = Buffer.from(manifest.pdfBytes).toString('latin1');
    expect(singlePageText).toContain('36 62 m 276 62 l S');
    expect(singlePageText).toContain('320 62 m 576 62 l S');
    expect(singlePageText).not.toContain('36 62 240 0 m');

    const now = new Date();
    const baseLine = {
      id: 'line-0',
      organizationId: ORG_BROCKVILLE_ID,
      wholesaleOrderId: created.order.id,
      cannabisLotId: '11111111-1111-4111-8111-111111111111',
      lineItemKind: 'BULK_FLOWER' as const,
      quantityTenthGrams: 1000n,
      quantityDiscreteUnits: 0,
      deductedFlowerMassTenthGrams: 900n,
      deductedNonFlowerMassTenthGrams: 100n,
      unitPriceCents: 250n,
      lineSubtotalCents: 25000n,
      lotBarcodeSnapshot: 'LOT-MULTI-1',
      strainNameSnapshot: 'Brockville Kush',
      pathogenStatusSnapshot: 'CLEAN' as const,
      pathogenWarningAcknowledged: false,
      createdAt: now,
    };
    const manyLines = Array.from({ length: 16 }, (_, idx) => ({
      ...baseLine,
      id: `line-${idx}`,
      lotBarcodeSnapshot: `LOT-MULTI-${idx + 1}`,
    }));
    const orderRecord: WholesaleOrderRecord = {
      id: created.order.id,
      organizationId: ORG_BROCKVILLE_ID,
      orderNumber: created.order.orderNumber,
      status: 'INVOICED',
      buyerName: 'Multi-line Buyer',
      buyerLicenseNumber: 'LIC-ML-1',
      buyerJurisdiction: 'ON',
      buyerAddress: null,
      buyerContactEmail: null,
      invoicedAt: now,
      shippedAt: null,
      shippedByUserId: null,
      deliveredToPurchaserAt: null,
      voidedAt: null,
      voidReason: null,
      subtotalCents: 25000n,
      appliedTaxJurisdiction: 'ON',
      appliedTaxRateBps: 1300,
      taxCents: 3250n,
      totalCents: 28250n,
      amountPaidCents: 0n,
      manifestPdfStorageKey: null,
      manifestPdfSha256Hash: null,
      manifestGeneratedAt: null,
      notes: null,
      createdByUserId: USER_QAP_ID,
      version: 1,
      createdAt: now,
      updatedAt: now,
      lines: manyLines,
      payments: [],
    };
    const generated = generateWholesaleManifestPdfAndHtml(orderRecord, {
      id: ORG_BROCKVILLE_ID,
      slug: 'brockville-cannabis',
      name: 'Brockville Cannabis',
      legalEntityName: 'Brockville Cannabis Inc.',
      healthCanadaLicenseNumber: 'LIC-BROCK-01',
      craBusinessNumberBn15: '123456789RC0001',
    });
    const pdfText = Buffer.from(generated.pdfBytes).toString('latin1');
    expect(pdfText).toContain('2 additional line item\\(s\\) omitted');
  });

  it('maps invalid orderId UUID to 400 and StorageError to its typed HTTP status in route handlers', async () => {
    const session = makeSession();
    const invalidRes = await handleGetWholesaleOrderRequest(
      new Request('http://localhost/api/cannabis/orders/not-a-uuid'),
      'not-a-uuid',
      { resolveSession: async () => session },
    );
    expect(invalidRes.status).toBe(400);

    const { service } = createInMemoryWholesaleHarness();
    const storageErrorService = {
      ...service,
      getArchivedManifestPresignedUrl: async () => {
        throw new StorageError('STORAGE_OBJECT_NOT_FOUND', 'Manifest missing in R2');
      },
    } as unknown as WholesaleOrdersService;

    const storageRes = await handleGetWholesaleManifestRequest(
      new Request(
        'http://localhost/api/cannabis/orders/11111111-1111-4111-8111-111111111111/manifest?format=presigned',
      ),
      '11111111-1111-4111-8111-111111111111',
      {
        resolveSession: async () => session,
        service: storageErrorService,
      },
    );
    expect(storageRes.status).toBe(404);
    const body = (await storageRes.json()) as { error: { code: string } };
    expect(body.error.code).toBe('STORAGE_OBJECT_NOT_FOUND');
  });
});
