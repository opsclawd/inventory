import type {
  CannabisLotStage,
  CannabisPathogenStatus,
  CannabisWholesaleLineItemKind,
  CannabisWholesaleOrderStatus,
  CannabisWholesalePaymentMethod,
} from '@prisma/client';
import type { TenantExecutionContext } from '@/infrastructure/db/tenant-transaction';
import type {
  ClonePathogenWarning,
  WholesaleOrderLotSnapshot,
  WholesaleShipmentCtlsEventSpec,
} from '@/core/domain';
import type { OrganizationPolicyRecord } from '@/core/config/policy-loader';

export class WholesaleOrderError extends Error {
  public readonly code: string;
  public readonly statusCode: number;
  public readonly details?: Readonly<Record<string, unknown>>;

  public constructor(
    code: string,
    message: string,
    statusCode = 400,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = 'WholesaleOrderError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

export interface WholesaleOrderOrganizationMeta {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly legalEntityName: string | null;
  readonly craBusinessNumberBn15: string | null;
  readonly healthCanadaLicenseNumber: string | null;
}

export interface WholesaleOrderLineRecord {
  readonly id: string;
  readonly organizationId: string;
  readonly wholesaleOrderId: string;
  readonly cannabisLotId: string;
  readonly lineItemKind: CannabisWholesaleLineItemKind;
  readonly quantityTenthGrams: bigint;
  readonly quantityDiscreteUnits: number;
  readonly deductedFlowerMassTenthGrams: bigint;
  readonly deductedNonFlowerMassTenthGrams: bigint;
  readonly unitPriceCents: bigint;
  readonly lineSubtotalCents: bigint;
  readonly lotBarcodeSnapshot: string;
  readonly strainNameSnapshot: string;
  readonly pathogenStatusSnapshot: CannabisPathogenStatus;
  readonly pathogenWarningAcknowledged: boolean;
  readonly createdAt: Date;
}

export interface WholesalePaymentRecord {
  readonly id: string;
  readonly organizationId: string;
  readonly wholesaleOrderId: string;
  readonly amountCents: bigint;
  readonly paymentMethod: CannabisWholesalePaymentMethod;
  readonly referenceNumber: string;
  readonly receivedAt: Date;
  readonly recordedByUserId: string;
  readonly idempotencyKey: string;
  readonly notes: string | null;
  readonly createdAt: Date;
}

export interface WholesaleOrderRecord {
  readonly id: string;
  readonly organizationId: string;
  readonly orderNumber: string;
  readonly status: CannabisWholesaleOrderStatus;
  readonly buyerName: string;
  readonly buyerLicenseNumber: string;
  readonly buyerJurisdiction: string;
  readonly buyerAddress: string | null;
  readonly buyerContactEmail: string | null;
  readonly invoicedAt: Date | null;
  readonly shippedAt: Date | null;
  readonly shippedByUserId: string | null;
  readonly deliveredToPurchaserAt: Date | null;
  readonly voidedAt: Date | null;
  readonly voidReason: string | null;
  readonly subtotalCents: bigint;
  readonly appliedTaxJurisdiction: string;
  readonly appliedTaxRateBps: number;
  readonly taxCents: bigint;
  readonly totalCents: bigint;
  readonly amountPaidCents: bigint;
  readonly manifestPdfStorageKey: string | null;
  readonly manifestPdfSha256Hash: string | null;
  readonly manifestGeneratedAt: Date | null;
  readonly notes: string | null;
  readonly createdByUserId: string;
  readonly version: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly lines: readonly WholesaleOrderLineRecord[];
  readonly payments: readonly WholesalePaymentRecord[];
}

export interface EligibleWholesaleLotSummary {
  readonly id: string;
  readonly lotBarcode: string;
  readonly strainName: string;
  readonly lotStage: CannabisLotStage;
  readonly pathogenStatus: CannabisPathogenStatus;
  readonly complianceHold: boolean;
  readonly qapReleasedAt: string | null;
  readonly netMassTenthGrams: string;
  readonly flowerMassTenthGrams: string;
  readonly nonFlowerMassTenthGrams: string;
  readonly discreteUnits: number;
  readonly eligibleKind: CannabisWholesaleLineItemKind;
  readonly hasNonBlockingPathogenWarning: boolean;
}

export interface WholesaleOrderLineDto {
  readonly id: string;
  readonly cannabisLotId: string;
  readonly lineItemKind: CannabisWholesaleLineItemKind;
  readonly quantityTenthGrams: string;
  readonly quantityDiscreteUnits: number;
  readonly deductedFlowerMassTenthGrams: string;
  readonly deductedNonFlowerMassTenthGrams: string;
  readonly unitPriceCents: string;
  readonly lineSubtotalCents: string;
  readonly lotBarcodeSnapshot: string;
  readonly strainNameSnapshot: string;
  readonly pathogenStatusSnapshot: CannabisPathogenStatus;
  readonly pathogenWarningAcknowledged: boolean;
  readonly createdAt: string;
}

export interface WholesalePaymentDto {
  readonly id: string;
  readonly amountCents: string;
  readonly paymentMethod: CannabisWholesalePaymentMethod;
  readonly referenceNumber: string;
  readonly receivedAt: string;
  readonly recordedByUserId: string;
  readonly idempotencyKey: string;
  readonly notes: string | null;
  readonly createdAt: string;
}

export interface WholesaleOrderDto {
  readonly id: string;
  readonly organizationId: string;
  readonly orderNumber: string;
  readonly status: CannabisWholesaleOrderStatus;
  readonly buyerName: string;
  readonly buyerLicenseNumber: string;
  readonly buyerJurisdiction: string;
  readonly buyerAddress: string | null;
  readonly buyerContactEmail: string | null;
  readonly invoicedAt: string | null;
  readonly shippedAt: string | null;
  readonly shippedByUserId: string | null;
  readonly deliveredToPurchaserAt: string | null;
  readonly voidedAt: string | null;
  readonly voidReason: string | null;
  readonly exciseDutyCents: '0';
  readonly subtotalCents: string;
  readonly appliedTaxJurisdiction: string;
  readonly appliedTaxRateBps: number;
  readonly taxCents: string;
  readonly totalCents: string;
  readonly amountPaidCents: string;
  readonly outstandingCents: string;
  readonly manifestPdfStorageKey: string | null;
  readonly manifestPdfSha256Hash: string | null;
  readonly manifestGeneratedAt: string | null;
  readonly notes: string | null;
  readonly createdByUserId: string;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lines: readonly WholesaleOrderLineDto[];
  readonly payments: readonly WholesalePaymentDto[];
}

export interface CreateWholesaleOrderInput {
  readonly buyerName: string;
  readonly buyerLicenseNumber: string;
  readonly buyerJurisdiction: string;
  readonly buyerAddress?: string | null;
  readonly buyerContactEmail?: string | null;
  readonly notes?: string | null;
  readonly issueInvoiceImmediately?: boolean;
  readonly lines: ReadonlyArray<{
    readonly cannabisLotId: string;
    readonly lineItemKind: CannabisWholesaleLineItemKind;
    readonly quantityTenthGrams?: string | number | bigint;
    readonly quantityDiscreteUnits?: number;
    readonly unitPriceCents: string | number | bigint;
    readonly pathogenWarningAcknowledged?: boolean;
  }>;
}

export interface CreateWholesaleOrderResult {
  readonly order: WholesaleOrderDto;
  readonly pathogenWarnings: readonly ClonePathogenWarning[];
}

export type WholesaleOrderLifecycleAction =
  | { readonly action: 'ISSUE_INVOICE'; readonly invoicedAt?: Date }
  | { readonly action: 'MARK_SHIPPED'; readonly shippedAt?: Date }
  | {
      readonly action: 'MARK_DELIVERED';
      readonly deliveredToPurchaserAt?: Date;
    }
  | { readonly action: 'VOID'; readonly voidReason: string; readonly voidedAt?: Date };

export interface RecordWholesalePaymentInput {
  readonly amountCents: string | number | bigint;
  readonly paymentMethod: CannabisWholesalePaymentMethod;
  readonly referenceNumber: string;
  readonly receivedAt?: Date;
  readonly idempotencyKey: string;
  readonly notes?: string | null;
}

export interface RecordWholesalePaymentResult {
  readonly order: WholesaleOrderDto;
  readonly payment: WholesalePaymentDto;
  readonly idempotentReplay: boolean;
}

export interface GeneratedManifestResult {
  readonly orderId: string;
  readonly orderNumber: string;
  readonly filename: string;
  readonly pdfBytes: Uint8Array;
  readonly html: string;
}

export interface ArchivedManifestResult {
  readonly order: WholesaleOrderDto;
  readonly storageKey: string;
  readonly sha256Hash: string;
  readonly presignedUrl: string;
}

export interface CreateOrderPersistenceInput {
  readonly id: string;
  readonly organizationId: string;
  readonly orderNumber: string;
  readonly status: 'DRAFT' | 'INVOICED';
  readonly buyerName: string;
  readonly buyerLicenseNumber: string;
  readonly buyerJurisdiction: string;
  readonly buyerAddress: string | null;
  readonly buyerContactEmail: string | null;
  readonly invoicedAt: Date | null;
  readonly subtotalCents: bigint;
  readonly appliedTaxJurisdiction: string;
  readonly appliedTaxRateBps: number;
  readonly taxCents: bigint;
  readonly totalCents: bigint;
  readonly notes: string | null;
  readonly createdByUserId: string;
  readonly lines: ReadonlyArray<{
    readonly id: string;
    readonly cannabisLotId: string;
    readonly lineItemKind: CannabisWholesaleLineItemKind;
    readonly quantityTenthGrams: bigint;
    readonly quantityDiscreteUnits: number;
    readonly deductedFlowerMassTenthGrams: bigint;
    readonly deductedNonFlowerMassTenthGrams: bigint;
    readonly unitPriceCents: bigint;
    readonly lineSubtotalCents: bigint;
    readonly lotBarcodeSnapshot: string;
    readonly strainNameSnapshot: string;
    readonly pathogenStatusSnapshot: CannabisPathogenStatus;
    readonly pathogenWarningAcknowledged: boolean;
    readonly remainingNetMassTenthGrams: bigint;
    readonly remainingFlowerMassTenthGrams: bigint;
    readonly remainingNonFlowerMassTenthGrams: bigint;
    readonly remainingDiscreteUnits: number;
  }>;
}

export interface WholesaleOrdersTx {
  readOrganizationPolicyRecord(
    organizationId: string,
  ): Promise<OrganizationPolicyRecord | null>;
  getOrganizationMeta(
    organizationId: string,
  ): Promise<WholesaleOrderOrganizationMeta | null>;
  listOrders(organizationId: string): Promise<readonly WholesaleOrderRecord[]>;
  findOrderById(
    organizationId: string,
    orderId: string,
  ): Promise<WholesaleOrderRecord | null>;
  findOrderByIdForUpdate(
    organizationId: string,
    orderId: string,
  ): Promise<WholesaleOrderRecord | null>;
  listEligibleLots(
    organizationId: string,
  ): Promise<readonly WholesaleOrderLotSnapshot[]>;
  lockLotsByIdsForUpdate(
    organizationId: string,
    lotIds: readonly string[],
  ): Promise<ReadonlyMap<string, WholesaleOrderLotSnapshot>>;
  generateNextOrderNumber(organizationId: string, year: number): Promise<string>;
  createOrderAndDeductLots(
    input: CreateOrderPersistenceInput,
  ): Promise<WholesaleOrderRecord>;
  updateOrderInvoiced(params: {
    readonly organizationId: string;
    readonly orderId: string;
    readonly invoicedAt: Date;
  }): Promise<WholesaleOrderRecord>;
  markOrderShippedAndAppendCtls(params: {
    readonly organizationId: string;
    readonly orderId: string;
    readonly shippedAt: Date;
    readonly shippedByUserId: string;
    readonly ctlsEvents: readonly WholesaleShipmentCtlsEventSpec[];
  }): Promise<WholesaleOrderRecord>;
  markOrderDelivered(params: {
    readonly organizationId: string;
    readonly orderId: string;
    readonly deliveredToPurchaserAt: Date;
  }): Promise<WholesaleOrderRecord>;
  voidOrderAndRestoreLots(params: {
    readonly organizationId: string;
    readonly orderId: string;
    readonly voidedAt: Date;
    readonly voidReason: string;
    readonly lines: readonly WholesaleOrderLineRecord[];
  }): Promise<WholesaleOrderRecord>;
  findPaymentByIdempotencyKey(
    organizationId: string,
    idempotencyKey: string,
  ): Promise<WholesalePaymentRecord | null>;
  appendPaymentAndUpdateOrder(params: {
    readonly organizationId: string;
    readonly orderId: string;
    readonly paymentId: string;
    readonly amountCents: bigint;
    readonly paymentMethod: CannabisWholesalePaymentMethod;
    readonly referenceNumber: string;
    readonly receivedAt: Date;
    readonly recordedByUserId: string;
    readonly idempotencyKey: string;
    readonly notes: string | null;
    readonly nextAmountPaidCents: bigint;
    readonly nextStatus: 'PARTIAL' | 'PAID';
  }): Promise<{
    readonly order: WholesaleOrderRecord;
    readonly payment: WholesalePaymentRecord;
  }>;
  updateOrderManifestEvidence(params: {
    readonly organizationId: string;
    readonly orderId: string;
    readonly storageKey: string;
    readonly sha256Hash: string;
    readonly generatedAt: Date;
  }): Promise<WholesaleOrderRecord>;
}

export interface WholesaleOrdersRepository {
  withTenantTransaction<T>(
    ctx: TenantExecutionContext,
    fn: (tx: WholesaleOrdersTx) => Promise<T>,
  ): Promise<T>;
}
