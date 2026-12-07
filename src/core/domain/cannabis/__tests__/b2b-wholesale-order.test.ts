import { describe, expect, it } from 'vitest';
import {
  assertWholesaleShipmentLotCompliance,
  buildWholesaleShipmentCtlsEvents,
  computeWholesaleOrderPreTaxRevenue,
  computeWholesalePaymentTransition,
  DomainRuleError,
  evaluateWholesaleOrderAllocation,
  type WholesaleOrderLotSnapshot,
} from '@/core/domain';
import { OrganizationType } from '@prisma/client';
import { JsonPolicyConfigAdapter } from '@/core/config/policy-loader';

async function makeTaxPolicy(isGstHstRegistered = true) {
  const base = await new JsonPolicyConfigAdapter({
    readOrganizationPolicy: async (organizationId) => ({
      organizationId,
      slug: 'ORG_CANNABIS_NURSERY_PROC',
      organizationType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
      policyConfigJson: null,
    }),
  }).getPolicyForOrg('test-org');
  return {
    ...base,
    domesticTaxPolicy: {
      ...base.domesticTaxPolicy,
      isGstHstRegistered,
      isOntarioEntityHstRegistered: isGstHstRegistered,
      isOntarioHstRegistered: isGstHstRegistered,
    },
  };
}

function makeFlowerLot(
  overrides: Partial<WholesaleOrderLotSnapshot> = {},
): WholesaleOrderLotSnapshot {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    lotBarcode: 'LOT-FLW-001',
    strainName: 'Brockville Kush',
    lotStage: 'DRIED_FLOWER',
    pathogenStatus: 'CLEAN',
    complianceHold: false,
    qapReleasedAt: new Date('2026-06-01T12:00:00Z'),
    netMassTenthGrams: 10000n, // 1,000.0 g
    flowerMassTenthGrams: 9000n,
    nonFlowerMassTenthGrams: 1000n,
    discreteUnits: 0,
    ...overrides,
  };
}

function makeCloneLot(
  overrides: Partial<WholesaleOrderLotSnapshot> = {},
): WholesaleOrderLotSnapshot {
  return {
    id: '22222222-2222-4222-8222-222222222222',
    lotBarcode: 'LOT-CLN-001',
    strainName: 'Brockville Haze',
    lotStage: 'CLONE_TRAY',
    pathogenStatus: 'CLEAN',
    complianceHold: false,
    qapReleasedAt: null,
    netMassTenthGrams: 0n,
    flowerMassTenthGrams: 0n,
    nonFlowerMassTenthGrams: 0n,
    discreteUnits: 200,
    ...overrides,
  };
}

describe('B2B Wholesale Order Pure Domain Logic (Issue #41)', () => {
  it('rejects flower allocation when QAP/CoA release is missing or complianceHold is active', async () => {
    const policy = await makeTaxPolicy(true);

    const unreleased = makeFlowerLot({ qapReleasedAt: null });
    expect(() =>
      evaluateWholesaleOrderAllocation(
        {
          buyerName: 'Buyer A',
          buyerLicenseNumber: 'LIC-001',
          buyerJurisdiction: 'ON',
          lines: [
            {
              cannabisLotId: unreleased.id,
              lineItemKind: 'BULK_FLOWER',
              quantityTenthGrams: 1000n,
              unitPriceCents: 250n,
            },
          ],
        },
        new Map([[unreleased.id, unreleased]]),
        policy,
      ),
    ).toThrowError(DomainRuleError);

    const held = makeFlowerLot({ complianceHold: true });
    expect(() =>
      evaluateWholesaleOrderAllocation(
        {
          buyerName: 'Buyer A',
          buyerLicenseNumber: 'LIC-001',
          buyerJurisdiction: 'ON',
          lines: [
            {
              cannabisLotId: held.id,
              lineItemKind: 'BULK_FLOWER',
              quantityTenthGrams: 1000n,
              unitPriceCents: 250n,
            },
          ],
        },
        new Map([[held.id, held]]),
        policy,
      ),
    ).toThrowError(/compliance hold/i);
  });

  it('rejects PACKAGED_RETAIL_UNIT flower lots to enforce excise-free Year 1 bulk boundary', async () => {
    const policy = await makeTaxPolicy(true);
    const packaged = makeFlowerLot({ lotStage: 'PACKAGED_RETAIL_UNIT' });
    expect(() =>
      evaluateWholesaleOrderAllocation(
        {
          buyerName: 'Buyer A',
          buyerLicenseNumber: 'LIC-001',
          buyerJurisdiction: 'ON',
          lines: [
            {
              cannabisLotId: packaged.id,
              lineItemKind: 'BULK_FLOWER',
              quantityTenthGrams: 1000n,
              unitPriceCents: 250n,
            },
          ],
        },
        new Map([[packaged.id, packaged]]),
        policy,
      ),
    ).toThrowError(/DRIED_FLOWER/);
  });

  it('hard-rejects QUARANTINED_POSITIVE clones and emits non-blocking warnings for UNTESTED / PENDING_LAB clones', async () => {
    const policy = await makeTaxPolicy(true);
    const quarantined = makeCloneLot({
      pathogenStatus: 'QUARANTINED_POSITIVE',
    });

    expect(() =>
      evaluateWholesaleOrderAllocation(
        {
          buyerName: 'Nursery Buyer',
          buyerLicenseNumber: 'LIC-002',
          buyerJurisdiction: 'ON',
          lines: [
            {
              cannabisLotId: quarantined.id,
              lineItemKind: 'CLONE',
              quantityDiscreteUnits: 50,
              unitPriceCents: 1500n,
            },
          ],
        },
        new Map([[quarantined.id, quarantined]]),
        policy,
      ),
    ).toThrowError(/QUARANTINED_POSITIVE/);

    const untested = makeCloneLot({ pathogenStatus: 'UNTESTED' });
    const pending = makeCloneLot({
      id: '33333333-3333-4333-8333-333333333333',
      lotBarcode: 'LOT-CLN-002',
      pathogenStatus: 'PENDING_LAB',
    });

    const result = evaluateWholesaleOrderAllocation(
      {
        buyerName: 'Nursery Buyer',
        buyerLicenseNumber: 'LIC-002',
        buyerJurisdiction: 'ON',
        lines: [
          {
            cannabisLotId: untested.id,
            lineItemKind: 'CLONE',
            quantityDiscreteUnits: 50,
            unitPriceCents: 1500n,
            pathogenWarningAcknowledged: true,
          },
          {
            cannabisLotId: pending.id,
            lineItemKind: 'CLONE',
            quantityDiscreteUnits: 20,
            unitPriceCents: 1800n,
          },
        ],
      },
      new Map([
        [untested.id, untested],
        [pending.id, pending],
      ]),
      policy,
    );

    expect(result.pathogenWarnings).toHaveLength(2);
    expect(result.pathogenWarnings[0]?.code).toBe(
      'CLONE_PATHOGEN_STATUS_WARNING',
    );
    expect(result.subtotalCents).toBe(50n * 1500n + 20n * 1800n);
    expect(result.lines[0]?.remainingDiscreteUnits).toBe(150);
    expect(result.lines[1]?.remainingDiscreteUnits).toBe(180);
  });

  it('computes exact BigInt tenth-gram flower deductions, over-allocation rejection, and RULE-TAX-HST-01 across provinces', async () => {
    const policy = await makeTaxPolicy(true);
    const flower = makeFlowerLot({
      netMassTenthGrams: 5000n, // 500.0 g
      flowerMassTenthGrams: 4500n,
      nonFlowerMassTenthGrams: 500n,
    });

    // Over-allocation rejection
    expect(() =>
      evaluateWholesaleOrderAllocation(
        {
          buyerName: 'Buyer ON',
          buyerLicenseNumber: 'LIC-ON',
          buyerJurisdiction: 'ON',
          lines: [
            {
              cannabisLotId: flower.id,
              lineItemKind: 'BULK_FLOWER',
              quantityTenthGrams: 5001n,
              unitPriceCents: 300n,
            },
          ],
        },
        new Map([[flower.id, flower]]),
        policy,
      ),
    ).toThrowError(/exceeds available/);

    // 250.0 g @ $3.00/g = $750.00 = 75,000 cents
    // ON (13% HST) = 9,750 cents -> total 84,750 cents
    const onOrder = evaluateWholesaleOrderAllocation(
      {
        buyerName: 'Buyer ON',
        buyerLicenseNumber: 'LIC-ON',
        buyerJurisdiction: 'ON',
        lines: [
          {
            cannabisLotId: flower.id,
            lineItemKind: 'BULK_FLOWER',
            quantityTenthGrams: 2500n,
            unitPriceCents: 300n,
          },
        ],
      },
      new Map([[flower.id, flower]]),
      policy,
    );
    expect(onOrder.exciseDutyCents).toBe(0n);
    expect(onOrder.subtotalCents).toBe(75000n);
    expect(onOrder.appliedTaxRateBps).toBe(1300);
    expect(onOrder.taxCents).toBe(9750n);
    expect(onOrder.totalCents).toBe(84750n);
    expect(onOrder.lines[0]?.deductedFlowerMassTenthGrams).toBe(2250n);
    expect(onOrder.lines[0]?.deductedNonFlowerMassTenthGrams).toBe(250n);
    expect(onOrder.lines[0]?.remainingNetMassTenthGrams).toBe(2500n);

    // AB (5% GST) = 3,750 cents -> total 78,750 cents
    const abOrder = evaluateWholesaleOrderAllocation(
      {
        buyerName: 'Buyer AB',
        buyerLicenseNumber: 'LIC-AB',
        buyerJurisdiction: 'AB',
        lines: [
          {
            cannabisLotId: flower.id,
            lineItemKind: 'BULK_FLOWER',
            quantityTenthGrams: 2500n,
            unitPriceCents: 300n,
          },
        ],
      },
      new Map([[flower.id, flower]]),
      policy,
    );
    expect(abOrder.appliedTaxRateBps).toBe(500);
    expect(abOrder.taxCents).toBe(3750n);
    expect(abOrder.totalCents).toBe(78750n);

    // NB (15% HST) = 11,250 cents -> total 86,250 cents
    const nbOrder = evaluateWholesaleOrderAllocation(
      {
        buyerName: 'Buyer NB',
        buyerLicenseNumber: 'LIC-NB',
        buyerJurisdiction: 'NB',
        lines: [
          {
            cannabisLotId: flower.id,
            lineItemKind: 'BULK_FLOWER',
            quantityTenthGrams: 2500n,
            unitPriceCents: 300n,
          },
        ],
      },
      new Map([[flower.id, flower]]),
      policy,
    );
    expect(nbOrder.appliedTaxRateBps).toBe(1500);
    expect(nbOrder.taxCents).toBe(11250n);
    expect(nbOrder.totalCents).toBe(86250n);
  });

  it('re-verifies live lot compliance before shipment and blocks post-allocation hold/quarantine/CoA revocation', () => {
    const heldFlower = makeFlowerLot({ complianceHold: true });
    expect(() =>
      assertWholesaleShipmentLotCompliance(
        [{ cannabisLotId: heldFlower.id, lineItemKind: 'BULK_FLOWER' }],
        new Map([[heldFlower.id, heldFlower]]),
      ),
    ).toThrowError(/compliance hold/i);

    const revokedCoaFlower = makeFlowerLot({ qapReleasedAt: null });
    expect(() =>
      assertWholesaleShipmentLotCompliance(
        [{ cannabisLotId: revokedCoaFlower.id, lineItemKind: 'BULK_FLOWER' }],
        new Map([[revokedCoaFlower.id, revokedCoaFlower]]),
      ),
    ).toThrowError(/QAP\/CoA release/i);

    const quarantinedClone = makeCloneLot({
      pathogenStatus: 'QUARANTINED_POSITIVE',
    });
    expect(() =>
      assertWholesaleShipmentLotCompliance(
        [{ cannabisLotId: quarantinedClone.id, lineItemKind: 'CLONE' }],
        new Map([[quarantinedClone.id, quarantinedClone]]),
      ),
    ).toThrowError(/QUARANTINED_POSITIVE/);
  });

  it('computes payment transitions, pro-rata net pre-tax scoreboard revenue, and CTLS transfer events', () => {
    expect(
      computeWholesalePaymentTransition(
        { status: 'INVOICED', totalCents: 11300n, amountPaidCents: 0n },
        5650n,
      ),
    ).toEqual({ nextAmountPaidCents: 5650n, nextStatus: 'PARTIAL' });

    expect(
      computeWholesalePaymentTransition(
        { status: 'PARTIAL', totalCents: 11300n, amountPaidCents: 5650n },
        5650n,
      ),
    ).toEqual({ nextAmountPaidCents: 11300n, nextStatus: 'PAID' });

    // Pro-rata net pre-tax: 50% of $113.00 paid -> $50.00 settled pre-tax (excl. $6.50 HST)
    expect(
      computeWholesaleOrderPreTaxRevenue({
        status: 'PARTIAL',
        subtotalCents: 10000n,
        taxCents: 1300n,
        totalCents: 11300n,
        amountPaidCents: 5650n,
      }),
    ).toEqual({
      billedPreTaxCents: 10000n,
      settledPreTaxCents: 5000n,
      outstandingPreTaxCents: 5000n,
      billedTaxCents: 1300n,
    });

    // DRAFT and VOIDED contribute zero
    expect(
      computeWholesaleOrderPreTaxRevenue({
        status: 'VOIDED',
        subtotalCents: 10000n,
        taxCents: 1300n,
        totalCents: 11300n,
        amountPaidCents: 0n,
      }).billedPreTaxCents,
    ).toBe(0n);

    const events = buildWholesaleShipmentCtlsEvents(
      {
        id: 'ord-1',
        organizationId: 'org-1',
        orderNumber: 'B2B-BROCK-2026-0001',
        buyerLicenseNumber: 'LIC-ON-1',
      },
      [
        {
          id: 'line-1',
          cannabisLotId: 'lot-1',
          lineItemKind: 'BULK_FLOWER',
          quantityTenthGrams: 2500n,
          quantityDiscreteUnits: 0,
          deductedFlowerMassTenthGrams: 2250n,
          deductedNonFlowerMassTenthGrams: 250n,
        },
        {
          id: 'line-2',
          cannabisLotId: 'lot-2',
          lineItemKind: 'CLONE',
          quantityTenthGrams: 0n,
          quantityDiscreteUnits: 40,
          deductedFlowerMassTenthGrams: 0n,
          deductedNonFlowerMassTenthGrams: 0n,
        },
      ],
      new Date('2026-06-15T15:00:00Z'),
      'user-1',
    );
    expect(events).toHaveLength(2);
    expect(events[0]?.eventType).toBe('B2B_WHOLESALE_TRANSFER');
    expect(events[0]?.ctlsReportingCategory).toBe('DRIED_CANNABIS');
    expect(events[0]?.netMassTenthGrams).toBe(-2500n);
    expect(events[1]?.ctlsReportingCategory).toBe('VEGETATIVE_PLANTS');
    expect(events[1]?.discreteUnits).toBe(-40);
  });
});
