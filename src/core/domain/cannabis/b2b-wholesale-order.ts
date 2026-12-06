import type {
  CannabisLotStage,
  CannabisPathogenStatus,
  CannabisWholesaleLineItemKind,
  CannabisWholesaleOrderStatus,
  CanonicalCannabisEventType,
} from '@prisma/client';
import type { CanadianProvinceOrTerritoryCode } from '../../ports';
import {
  assertNonEmptyTrimmedString,
  assertPositiveBigInt,
  assertPositiveSafeInt,
  bigIntToSafeNumber,
  divideBigIntHalfUp,
  DomainRuleError,
} from '../domain-primitives';
import {
  computeDomesticSaleTaxAndSettlement,
  type CheckoutTaxPolicySlice,
} from '../vault-pricing-and-checkout-corridor';

export const CANADIAN_PROVINCE_TERRITORY_CODES = [
  'AB',
  'BC',
  'MB',
  'NB',
  'NL',
  'NS',
  'NT',
  'NU',
  'ON',
  'PE',
  'QC',
  'SK',
  'YT',
] as const satisfies readonly CanadianProvinceOrTerritoryCode[];

const VALID_JURISDICTIONS = new Set<string>(CANADIAN_PROVINCE_TERRITORY_CODES);

export interface WholesaleOrderLotSnapshot {
  readonly id: string;
  readonly lotBarcode: string;
  readonly strainName: string;
  readonly lotStage: CannabisLotStage;
  readonly pathogenStatus: CannabisPathogenStatus;
  readonly complianceHold: boolean;
  readonly qapReleasedAt: Date | null;
  readonly netMassTenthGrams: bigint;
  readonly flowerMassTenthGrams: bigint;
  readonly nonFlowerMassTenthGrams: bigint;
  readonly discreteUnits: number;
}

export interface WholesaleOrderLineRequest {
  readonly cannabisLotId: string;
  readonly lineItemKind: CannabisWholesaleLineItemKind;
  readonly quantityTenthGrams?: bigint;
  readonly quantityDiscreteUnits?: number;
  readonly unitPriceCents: bigint;
  readonly pathogenWarningAcknowledged?: boolean;
}

export interface WholesaleOrderAllocationInput {
  readonly buyerName: string;
  readonly buyerLicenseNumber: string;
  readonly buyerJurisdiction: string;
  readonly lines: readonly WholesaleOrderLineRequest[];
}

export interface ClonePathogenWarning {
  readonly code: 'CLONE_PATHOGEN_STATUS_WARNING';
  readonly lotId: string;
  readonly lotBarcode: string;
  readonly pathogenStatus: 'UNTESTED' | 'PENDING_LAB';
  readonly message: string;
}

export interface EvaluatedWholesaleOrderLine {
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
}

export interface EvaluatedWholesaleOrderAllocation {
  readonly buyerName: string;
  readonly buyerLicenseNumber: string;
  readonly buyerJurisdiction: CanadianProvinceOrTerritoryCode;
  readonly appliedTaxJurisdiction: CanadianProvinceOrTerritoryCode;
  readonly appliedTaxRateBps: number;
  readonly exciseDutyCents: bigint;
  readonly subtotalCents: bigint;
  readonly taxCents: bigint;
  readonly totalCents: bigint;
  readonly lines: readonly EvaluatedWholesaleOrderLine[];
  readonly pathogenWarnings: readonly ClonePathogenWarning[];
}

export function normalizeCanadianJurisdiction(
  jurisdiction: string,
): CanadianProvinceOrTerritoryCode {
  const normalized = jurisdiction.trim().toUpperCase();
  if (!VALID_JURISDICTIONS.has(normalized)) {
    throw new DomainRuleError(
      'INVALID_CANADIAN_PROVINCE_CODE',
      `Unsupported Canadian province/territory code "${jurisdiction}" for B2B wholesale order.`,
      { buyerJurisdiction: jurisdiction },
    );
  }
  return normalized as CanadianProvinceOrTerritoryCode;
}

function computeProportionalFlowerSplit(
  quantityTenthGrams: bigint,
  lot: WholesaleOrderLotSnapshot,
): {
  readonly deductedFlower: bigint;
  readonly deductedNonFlower: bigint;
  readonly remainingFlower: bigint;
  readonly remainingNonFlower: bigint;
} {
  if (
    lot.netMassTenthGrams <= 0n ||
    lot.flowerMassTenthGrams + lot.nonFlowerMassTenthGrams !==
      lot.netMassTenthGrams
  ) {
    // Fallback if legacy lot split does not sum cleanly to netMassTenthGrams
    const deductedFlower =
      quantityTenthGrams <= lot.flowerMassTenthGrams
        ? quantityTenthGrams
        : lot.flowerMassTenthGrams;
    const deductedNonFlower = quantityTenthGrams - deductedFlower;
    return {
      deductedFlower,
      deductedNonFlower,
      remainingFlower:
        lot.flowerMassTenthGrams >= deductedFlower
          ? lot.flowerMassTenthGrams - deductedFlower
          : 0n,
      remainingNonFlower:
        lot.nonFlowerMassTenthGrams >= deductedNonFlower
          ? lot.nonFlowerMassTenthGrams - deductedNonFlower
          : 0n,
    };
  }

  if (quantityTenthGrams === lot.netMassTenthGrams) {
    return {
      deductedFlower: lot.flowerMassTenthGrams,
      deductedNonFlower: lot.nonFlowerMassTenthGrams,
      remainingFlower: 0n,
      remainingNonFlower: 0n,
    };
  }

  let deductedFlower = divideBigIntHalfUp(
    quantityTenthGrams * lot.flowerMassTenthGrams,
    lot.netMassTenthGrams,
  );
  if (deductedFlower > lot.flowerMassTenthGrams) {
    deductedFlower = lot.flowerMassTenthGrams;
  }
  let deductedNonFlower = quantityTenthGrams - deductedFlower;
  if (deductedNonFlower > lot.nonFlowerMassTenthGrams) {
    deductedNonFlower = lot.nonFlowerMassTenthGrams;
    deductedFlower = quantityTenthGrams - deductedNonFlower;
  }

  return {
    deductedFlower,
    deductedNonFlower,
    remainingFlower: lot.flowerMassTenthGrams - deductedFlower,
    remainingNonFlower: lot.nonFlowerMassTenthGrams - deductedNonFlower,
  };
}

/**
 * Pure offline evaluator for Brockville Year 1 bulk unpackaged B2B flower & clone orders.
 * Enforces CoA/QAP release for flower, pathogen quarantine vs warning for clones,
 * exact BigInt tenth-gram / integer clone math, zero excise duty, and RULE-TAX-HST-01.
 */
export function evaluateWholesaleOrderAllocation(
  input: WholesaleOrderAllocationInput,
  lotsById: ReadonlyMap<string, WholesaleOrderLotSnapshot>,
  policy: CheckoutTaxPolicySlice,
): EvaluatedWholesaleOrderAllocation {
  const buyerName = assertNonEmptyTrimmedString(
    input.buyerName,
    'WHOLESALE_BUYER_REQUIRED',
    'buyerName is required.',
  );
  const buyerLicenseNumber = assertNonEmptyTrimmedString(
    input.buyerLicenseNumber,
    'WHOLESALE_BUYER_REQUIRED',
    'buyerLicenseNumber is required.',
  );

  const buyerJurisdiction = normalizeCanadianJurisdiction(
    input.buyerJurisdiction,
  );

  if (input.lines.length === 0) {
    throw new DomainRuleError(
      'WHOLESALE_LINES_REQUIRED',
      'At least one flower or clone lot line item is required for a B2B wholesale order.',
    );
  }

  const seenLotIds = new Set<string>();
  const evaluatedLines: EvaluatedWholesaleOrderLine[] = [];
  const pathogenWarnings: ClonePathogenWarning[] = [];
  let subtotalCents = 0n;

  for (const line of input.lines) {
    if (seenLotIds.has(line.cannabisLotId)) {
      throw new DomainRuleError(
        'WHOLESALE_DUPLICATE_LOT',
        `Duplicate cannabis lot "${line.cannabisLotId}" in wholesale order.`,
        { cannabisLotId: line.cannabisLotId },
      );
    }
    seenLotIds.add(line.cannabisLotId);

    const lot = lotsById.get(line.cannabisLotId);
    if (!lot) {
      throw new DomainRuleError(
        'INVALID_INPUT',
        `Cannabis lot "${line.cannabisLotId}" was not found in the active organization.`,
        { cannabisLotId: line.cannabisLotId },
      );
    }

    const unitPriceCents = assertPositiveBigInt(
      line.unitPriceCents,
      'unitPriceCents',
    );

    if (lot.complianceHold) {
      throw new DomainRuleError(
        'LOT_COMPLIANCE_HOLD_ACTIVE',
        `Lot ${lot.lotBarcode} is on active compliance hold and cannot be allocated.`,
        { lotId: lot.id, lotBarcode: lot.lotBarcode },
      );
    }

    if (line.lineItemKind === 'BULK_FLOWER') {
      if (lot.lotStage !== 'DRIED_FLOWER') {
        throw new DomainRuleError(
          'WHOLESALE_FLOWER_STAGE_INVALID',
          `Lot ${lot.lotBarcode} has stage ${lot.lotStage}; only unpackaged DRIED_FLOWER lots are eligible for Year 1 bulk B2B flower sales.`,
          { lotId: lot.id, lotBarcode: lot.lotBarcode, lotStage: lot.lotStage },
        );
      }

      if (lot.qapReleasedAt === null) {
        throw new DomainRuleError(
          'WHOLESALE_FLOWER_COA_REQUIRED',
          `Lot ${lot.lotBarcode} has not been QAP/CoA released and cannot be allocated for bulk flower sale.`,
          { lotId: lot.id, lotBarcode: lot.lotBarcode },
        );
      }

      const quantityTenthGrams = assertPositiveBigInt(
        line.quantityTenthGrams ?? 0n,
        'quantityTenthGrams',
      );

      if (quantityTenthGrams > lot.netMassTenthGrams) {
        throw new DomainRuleError(
          'INSUFFICIENT_LOT_MASS',
          `Requested ${quantityTenthGrams.toString()} tenth-grams for lot ${lot.lotBarcode} exceeds available ${lot.netMassTenthGrams.toString()} tenth-grams.`,
          {
            lotId: lot.id,
            lotBarcode: lot.lotBarcode,
            requestedTenthGrams: quantityTenthGrams.toString(),
            availableTenthGrams: lot.netMassTenthGrams.toString(),
          },
        );
      }

      const lineSubtotalCents = divideBigIntHalfUp(
        quantityTenthGrams * unitPriceCents,
        10n,
      );
      if (lineSubtotalCents <= 0n) {
        throw new DomainRuleError(
          'INVALID_MONETARY_AMOUNT',
          `Line subtotal for lot ${lot.lotBarcode} must be at least 1 cent.`,
        );
      }

      const split = computeProportionalFlowerSplit(quantityTenthGrams, lot);
      subtotalCents += lineSubtotalCents;

      evaluatedLines.push({
        cannabisLotId: lot.id,
        lineItemKind: 'BULK_FLOWER',
        quantityTenthGrams,
        quantityDiscreteUnits: 0,
        deductedFlowerMassTenthGrams: split.deductedFlower,
        deductedNonFlowerMassTenthGrams: split.deductedNonFlower,
        unitPriceCents,
        lineSubtotalCents,
        lotBarcodeSnapshot: lot.lotBarcode,
        strainNameSnapshot: lot.strainName,
        pathogenStatusSnapshot: lot.pathogenStatus,
        pathogenWarningAcknowledged: false,
        remainingNetMassTenthGrams: lot.netMassTenthGrams - quantityTenthGrams,
        remainingFlowerMassTenthGrams: split.remainingFlower,
        remainingNonFlowerMassTenthGrams: split.remainingNonFlower,
        remainingDiscreteUnits: lot.discreteUnits,
      });
      continue;
    }

    // CLONE allocation
    if (
      lot.lotStage !== 'CLONE_TRAY' &&
      lot.lotStage !== 'VEGETATIVE_BATCH'
    ) {
      throw new DomainRuleError(
        'WHOLESALE_CLONE_STAGE_INVALID',
        `Lot ${lot.lotBarcode} has stage ${lot.lotStage}; only CLONE_TRAY or VEGETATIVE_BATCH lots are eligible for clone wholesale.`,
        { lotId: lot.id, lotBarcode: lot.lotBarcode, lotStage: lot.lotStage },
      );
    }

    if (lot.pathogenStatus === 'QUARANTINED_POSITIVE') {
      throw new DomainRuleError(
        'CLONE_LOT_PATHOGEN_QUARANTINED',
        `Clone lot ${lot.lotBarcode} is QUARANTINED_POSITIVE for pathogens (e.g. HpLVd) and is strictly blocked from B2B wholesale.`,
        { lotId: lot.id, lotBarcode: lot.lotBarcode },
      );
    }

    if (
      lot.pathogenStatus === 'UNTESTED' ||
      lot.pathogenStatus === 'PENDING_LAB'
    ) {
      pathogenWarnings.push({
        code: 'CLONE_PATHOGEN_STATUS_WARNING',
        lotId: lot.id,
        lotBarcode: lot.lotBarcode,
        pathogenStatus: lot.pathogenStatus,
        message: `Clone lot ${lot.lotBarcode} has pathogen status ${lot.pathogenStatus} (non-blocking advisory).`,
      });
    }

    const quantityDiscreteUnits = assertPositiveSafeInt(
      line.quantityDiscreteUnits ?? 0,
      'quantityDiscreteUnits',
    );

    if (quantityDiscreteUnits > lot.discreteUnits) {
      throw new DomainRuleError(
        'INSUFFICIENT_LOT_DISCRETE_UNITS',
        `Requested ${quantityDiscreteUnits} clones for lot ${lot.lotBarcode} exceeds available ${lot.discreteUnits} units.`,
        {
          lotId: lot.id,
          lotBarcode: lot.lotBarcode,
          requestedUnits: quantityDiscreteUnits,
          availableUnits: lot.discreteUnits,
        },
      );
    }

    const lineSubtotalCents = BigInt(quantityDiscreteUnits) * unitPriceCents;
    subtotalCents += lineSubtotalCents;

    evaluatedLines.push({
      cannabisLotId: lot.id,
      lineItemKind: 'CLONE',
      quantityTenthGrams: 0n,
      quantityDiscreteUnits,
      deductedFlowerMassTenthGrams: 0n,
      deductedNonFlowerMassTenthGrams: 0n,
      unitPriceCents,
      lineSubtotalCents,
      lotBarcodeSnapshot: lot.lotBarcode,
      strainNameSnapshot: lot.strainName,
      pathogenStatusSnapshot: lot.pathogenStatus,
      pathogenWarningAcknowledged:
        lot.pathogenStatus === 'UNTESTED' ||
        lot.pathogenStatus === 'PENDING_LAB'
          ? Boolean(line.pathogenWarningAcknowledged)
          : false,
      remainingNetMassTenthGrams: lot.netMassTenthGrams,
      remainingFlowerMassTenthGrams: lot.flowerMassTenthGrams,
      remainingNonFlowerMassTenthGrams: lot.nonFlowerMassTenthGrams,
      remainingDiscreteUnits: lot.discreteUnits - quantityDiscreteUnits,
    });
  }

  const taxResult = computeDomesticSaleTaxAndSettlement(
    {
      channel: 'CAR_PART_WHOLESALE',
      deliveryMethod: 'SELLER_SHIPPED_PARCEL_OR_FREIGHT',
      subtotalMinor: bigIntToSafeNumber(subtotalCents, 'subtotalCents'),
      destinationCountryCode: 'CA',
      destinationProvinceOrState: buyerJurisdiction,
      paymentMethod: 'EFT_WIRE',
      platformFeeMinor: 0,
      shippingCostMinor: 0,
    },
    policy,
  );

  const taxCents = BigInt(taxResult.taxOrVatMinor);
  const totalCents = subtotalCents + taxCents;

  return {
    buyerName,
    buyerLicenseNumber,
    buyerJurisdiction,
    appliedTaxJurisdiction: buyerJurisdiction,
    appliedTaxRateBps: taxResult.appliedTaxRateBps,
    exciseDutyCents: 0n,
    subtotalCents,
    taxCents,
    totalCents,
    lines: evaluatedLines,
    pathogenWarnings,
  };
}

/**
 * Re-verifies live lot compliance right before physical dispatch (`shippedAt`).
 * Blocks shipment if any allocated lot was placed on complianceHold, had QAP release revoked,
 * or tested QUARANTINED_POSITIVE after initial allocation.
 */
export function assertWholesaleShipmentLotCompliance(
  lines: ReadonlyArray<{
    readonly cannabisLotId: string;
    readonly lineItemKind: CannabisWholesaleLineItemKind;
  }>,
  lotsById: ReadonlyMap<string, WholesaleOrderLotSnapshot>,
): void {
  for (const line of lines) {
    const lot = lotsById.get(line.cannabisLotId);
    if (!lot) {
      throw new DomainRuleError(
        'INVALID_INPUT',
        `Allocated lot "${line.cannabisLotId}" not found for shipment compliance check.`,
        { cannabisLotId: line.cannabisLotId },
      );
    }

    if (lot.complianceHold) {
      throw new DomainRuleError(
        'LOT_COMPLIANCE_HOLD_ACTIVE',
        `Shipment blocked: lot ${lot.lotBarcode} is currently on compliance hold.`,
        { lotId: lot.id, lotBarcode: lot.lotBarcode },
      );
    }

    if (lot.pathogenStatus === 'QUARANTINED_POSITIVE') {
      throw new DomainRuleError(
        'CLONE_LOT_PATHOGEN_QUARANTINED',
        `Shipment blocked: lot ${lot.lotBarcode} is QUARANTINED_POSITIVE for pathogens.`,
        { lotId: lot.id, lotBarcode: lot.lotBarcode },
      );
    }

    if (line.lineItemKind === 'BULK_FLOWER' && lot.qapReleasedAt === null) {
      throw new DomainRuleError(
        'WHOLESALE_FLOWER_COA_REQUIRED',
        `Shipment blocked: bulk flower lot ${lot.lotBarcode} no longer has an active QAP/CoA release.`,
        { lotId: lot.id, lotBarcode: lot.lotBarcode },
      );
    }
  }
}

export interface WholesalePaymentTransitionResult {
  readonly nextAmountPaidCents: bigint;
  readonly nextStatus: 'PARTIAL' | 'PAID';
}

export function computeWholesalePaymentTransition(
  order: {
    readonly status: CannabisWholesaleOrderStatus;
    readonly totalCents: bigint;
    readonly amountPaidCents: bigint;
  },
  paymentAmountCents: bigint,
): WholesalePaymentTransitionResult {
  if (
    order.status === 'DRAFT' ||
    order.status === 'VOIDED' ||
    order.status === 'PAID'
  ) {
    throw new DomainRuleError(
      'WHOLESALE_INVALID_TRANSITION',
      `Cannot record payment on wholesale order in status ${order.status}.`,
      { status: order.status },
    );
  }

  if (paymentAmountCents <= 0n) {
    throw new DomainRuleError(
      'WHOLESALE_PAYMENT_INVALID',
      'Payment amount must be greater than 0 cents.',
    );
  }

  const nextAmountPaidCents = order.amountPaidCents + paymentAmountCents;
  if (nextAmountPaidCents > order.totalCents) {
    throw new DomainRuleError(
      'WHOLESALE_PAYMENT_EXCEEDS_TOTAL',
      `Payment of ${paymentAmountCents.toString()} cents would exceed remaining balance (${(order.totalCents - order.amountPaidCents).toString()} cents).`,
      {
        paymentAmountCents: paymentAmountCents.toString(),
        remainingBalanceCents: (order.totalCents - order.amountPaidCents).toString(),
      },
    );
  }

  return {
    nextAmountPaidCents,
    nextStatus: nextAmountPaidCents === order.totalCents ? 'PAID' : 'PARTIAL',
  };
}

export interface WholesaleOrderPreTaxRevenue {
  readonly billedPreTaxCents: bigint;
  readonly settledPreTaxCents: bigint;
  readonly outstandingPreTaxCents: bigint;
  readonly billedTaxCents: bigint;
}

/**
 * Computes net pre-tax billed & pro-rata settled revenue for the Buyout Scoreboard.
 * Strictly excludes taxCents, DRAFT orders, and VOIDED orders.
 */
export function computeWholesaleOrderPreTaxRevenue(order: {
  readonly status: CannabisWholesaleOrderStatus;
  readonly subtotalCents: bigint;
  readonly taxCents: bigint;
  readonly totalCents: bigint;
  readonly amountPaidCents: bigint;
}): WholesaleOrderPreTaxRevenue {
  if (order.status === 'DRAFT' || order.status === 'VOIDED') {
    return {
      billedPreTaxCents: 0n,
      settledPreTaxCents: 0n,
      outstandingPreTaxCents: 0n,
      billedTaxCents: 0n,
    };
  }

  const billedPreTaxCents = order.subtotalCents;
  const billedTaxCents = order.taxCents;

  let settledPreTaxCents = 0n;
  if (order.amountPaidCents > 0n && order.totalCents > 0n) {
    if (order.amountPaidCents >= order.totalCents) {
      settledPreTaxCents = order.subtotalCents;
    } else {
      settledPreTaxCents = divideBigIntHalfUp(
        order.amountPaidCents * order.subtotalCents,
        order.totalCents,
      );
      if (settledPreTaxCents > order.subtotalCents) {
        settledPreTaxCents = order.subtotalCents;
      }
    }
  }

  return {
    billedPreTaxCents,
    settledPreTaxCents,
    outstandingPreTaxCents: billedPreTaxCents - settledPreTaxCents,
    billedTaxCents,
  };
}

export interface WholesaleShipmentCtlsEventSpec {
  readonly organizationId: string;
  readonly cannabisLotId: string;
  readonly wholesaleOrderId: string;
  readonly eventType: CanonicalCannabisEventType;
  readonly ctlsReportingCategory: 'DRIED_CANNABIS' | 'VEGETATIVE_PLANTS';
  readonly netMassTenthGrams: bigint;
  readonly flowerMassTenthGrams: bigint;
  readonly nonFlowerMassTenthGrams: bigint;
  readonly discreteUnits: number;
  readonly reasonNote: string;
  readonly recordedByUserId: string;
  readonly idempotencyKey: string;
  readonly occurredAt: Date;
}

export function buildWholesaleShipmentCtlsEvents(
  order: {
    readonly id: string;
    readonly organizationId: string;
    readonly orderNumber: string;
    readonly buyerLicenseNumber: string;
  },
  lines: ReadonlyArray<{
    readonly id: string;
    readonly cannabisLotId: string;
    readonly lineItemKind: CannabisWholesaleLineItemKind;
    readonly quantityTenthGrams: bigint;
    readonly quantityDiscreteUnits: number;
    readonly deductedFlowerMassTenthGrams: bigint;
    readonly deductedNonFlowerMassTenthGrams: bigint;
  }>,
  shippedAt: Date,
  actorUserId: string,
): readonly WholesaleShipmentCtlsEventSpec[] {
  return lines.map((line) => {
    const isFlower = line.lineItemKind === 'BULK_FLOWER';
    return {
      organizationId: order.organizationId,
      cannabisLotId: line.cannabisLotId,
      wholesaleOrderId: order.id,
      eventType: 'B2B_WHOLESALE_TRANSFER',
      ctlsReportingCategory: isFlower ? 'DRIED_CANNABIS' : 'VEGETATIVE_PLANTS',
      netMassTenthGrams: isFlower ? -line.quantityTenthGrams : 0n,
      flowerMassTenthGrams: isFlower ? -line.deductedFlowerMassTenthGrams : 0n,
      nonFlowerMassTenthGrams: isFlower
        ? -line.deductedNonFlowerMassTenthGrams
        : 0n,
      discreteUnits: isFlower ? 0 : -line.quantityDiscreteUnits,
      reasonNote: `B2B wholesale transfer ${order.orderNumber} to licensee ${order.buyerLicenseNumber}`,
      recordedByUserId: actorUserId,
      idempotencyKey: `b2b-ship:${order.id}:${line.id}`,
      occurredAt: shippedAt,
    };
  });
}
