import { describe, expect, it } from 'vitest';
import { DomainRuleError } from '../../domain-primitives';
import {
  SQM_TO_SQCM,
  STATUTORY_MICRO_CULTIVATION_MAX_CANOPY_SQCM,
  STATUTORY_MICRO_CULTIVATION_MAX_CANOPY_SQM,
  assertCanopyWithinMicroLimit,
  assertMotherEligibleForPropagation,
  evaluateCanopyUtilization,
  evaluateMotherPropagationEligibility,
  formatSqCmAsSqm,
} from '../mother-and-canopy';

const ORG_CANNABIS = 'org-cannabis-brockville';
const ORG_OTHER = 'org-salvage-kemptville';

describe('mother-and-canopy: Mother HLVd / Pathogen Guards', () => {
  it('allows CLEAN mother lot with zero blocking codes and zero advisories', () => {
    const result = assertMotherEligibleForPropagation({
      lotId: 'lot-mother-1',
      organizationId: ORG_CANNABIS,
      lotStage: 'MOTHER_PLANT',
      pathogenStatus: 'CLEAN',
      complianceHold: false,
      lastPathogenTestedAt: '2026-04-01T12:00:00Z',
    });

    expect(result.allowed).toBe(true);
    expect(result.blockingCodes).toEqual([]);
    expect(result.advisoryCodes).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.boundaryKind).toBe('INTERNAL_QAP_POLICY');
  });

  it('allows UNTESTED and PENDING_LAB mothers while emitting non-blocking advisories', () => {
    const untested = assertMotherEligibleForPropagation({
      lotId: 'lot-mother-untested',
      organizationId: ORG_CANNABIS,
      lotStage: 'MOTHER_PLANT',
      pathogenStatus: 'UNTESTED',
      complianceHold: false,
    });
    expect(untested.allowed).toBe(true);
    expect(untested.blockingCodes).toEqual([]);
    expect(untested.advisoryCodes).toEqual(['MOTHER_PATHOGEN_UNTESTED']);
    expect(untested.warnings.length).toBe(1);

    const pending = assertMotherEligibleForPropagation({
      lotId: 'lot-mother-pending',
      organizationId: ORG_CANNABIS,
      lotStage: 'MOTHER_PLANT',
      pathogenStatus: 'PENDING_LAB',
      complianceHold: false,
    });
    expect(pending.allowed).toBe(true);
    expect(pending.blockingCodes).toEqual([]);
    expect(pending.advisoryCodes).toEqual(['MOTHER_PATHOGEN_PENDING_LAB']);
    expect(pending.warnings.length).toBe(1);
  });

  it('hard-blocks QUARANTINED_POSITIVE mother with 422 MOTHER_PATHOGEN_QUARANTINED', () => {
    const evalResult = evaluateMotherPropagationEligibility({
      lotId: 'lot-mother-hlvd',
      organizationId: ORG_CANNABIS,
      lotStage: 'MOTHER_PLANT',
      pathogenStatus: 'QUARANTINED_POSITIVE',
      complianceHold: false,
    });
    expect(evalResult.allowed).toBe(false);
    expect(evalResult.blockingCodes).toEqual(['MOTHER_PATHOGEN_QUARANTINED']);

    expect(() =>
      assertMotherEligibleForPropagation({
        lotId: 'lot-mother-hlvd',
        organizationId: ORG_CANNABIS,
        lotStage: 'MOTHER_PLANT',
        pathogenStatus: 'QUARANTINED_POSITIVE',
        complianceHold: true,
      }),
    ).toThrowError(DomainRuleError);

    try {
      assertMotherEligibleForPropagation({
        lotId: 'lot-mother-hlvd',
        organizationId: ORG_CANNABIS,
        lotStage: 'MOTHER_PLANT',
        pathogenStatus: 'QUARANTINED_POSITIVE',
        complianceHold: true,
      });
    } catch (err) {
      expect(err).toBeInstanceOf(DomainRuleError);
      const domainErr = err as DomainRuleError;
      expect(domainErr.status).toBe(422);
      expect(domainErr.code).toBe('MOTHER_PATHOGEN_QUARANTINED');
    }
  });

  it('blocks complianceHold=true on CLEAN mother and rejects non-MOTHER_PLANT stages', () => {
    const holdRes = evaluateMotherPropagationEligibility({
      lotId: 'lot-mother-hold',
      organizationId: ORG_CANNABIS,
      lotStage: 'MOTHER_PLANT',
      pathogenStatus: 'CLEAN',
      complianceHold: true,
    });
    expect(holdRes.allowed).toBe(false);
    expect(holdRes.blockingCodes).toEqual(['LOT_COMPLIANCE_HOLD_ACTIVE']);

    const wrongStage = evaluateMotherPropagationEligibility({
      lotId: 'lot-veg-1',
      organizationId: ORG_CANNABIS,
      lotStage: 'VEGETATIVE_BATCH',
      pathogenStatus: 'CLEAN',
      complianceHold: false,
    });
    expect(wrongStage.allowed).toBe(false);
    expect(wrongStage.blockingCodes).toEqual(['INVALID_MOTHER_LOT_STAGE']);
  });
});

describe('mother-and-canopy: SOR/2025-43 800 m² Stacked Canopy Calculator', () => {
  it('exposes exact 800 m² / 8,000,000 cm² constants and formats cm² to m²', () => {
    expect(STATUTORY_MICRO_CULTIVATION_MAX_CANOPY_SQM).toBe(800);
    expect(SQM_TO_SQCM).toBe(10_000);
    expect(STATUTORY_MICRO_CULTIVATION_MAX_CANOPY_SQCM).toBe(8_000_000);
    expect(formatSqCmAsSqm(0)).toBe('0.0000');
    expect(formatSqCmAsSqm(1)).toBe('0.0001');
    expect(formatSqCmAsSqm(8_000_000)).toBe('800.0000');
  });

  it('permits exact 800.0000 m² (8,000,000 cm²) and rejects 8,000,001 cm²', () => {
    const exactLimit = assertCanopyWithinMicroLimit({
      organizationId: ORG_CANNABIS,
      tiers: [
        {
          tierId: 'rack-a',
          roomCode: 'FLOWER-A',
          lengthCm: 1000,
          widthCm: 400,
          stackedTierCount: 2, // 800,000 cm²
        },
        {
          tierId: 'rack-b',
          roomCode: 'FLOWER-B',
          areaPerTierSqCm: 2_400_000,
          stackedTierCount: 3, // 7,200,000 cm²
        },
      ],
    });

    expect(exactLimit.allowed).toBe(true);
    expect(exactLimit.exceedsLimit).toBe(false);
    expect(exactLimit.totalActiveAreaSqCm).toBe(8_000_000);
    expect(exactLimit.totalActiveAreaSqm).toBe(800);
    expect(exactLimit.totalActiveAreaSqmFormatted).toBe('800.0000');
    expect(exactLimit.remainingAreaSqCm).toBe(0);
    expect(exactLimit.remainingAreaSqm).toBe(0);
    expect(exactLimit.excessAreaSqCm).toBe(0);
    expect(exactLimit.utilizationBps).toBe(10_000);
    expect(exactLimit.utilizationPct).toBe(100);
    expect(exactLimit.boundaryKind).toBe('STATUTORY_HEALTH_CANADA_SOR_2025_43');

    const oneSqCmOver = evaluateCanopyUtilization({
      organizationId: ORG_CANNABIS,
      tiers: [
        {
          tierId: 'rack-full',
          areaPerTierSqCm: 8_000_001,
        },
      ],
    });
    expect(oneSqCmOver.allowed).toBe(false);
    expect(oneSqCmOver.exceedsLimit).toBe(true);
    expect(oneSqCmOver.excessAreaSqCm).toBe(1);
    expect(oneSqCmOver.excessAreaSqm).toBe(0.0001);
    expect(oneSqCmOver.blockingCodes).toEqual(['CANOPY_LIMIT_EXCEEDED']);

    expect(() =>
      assertCanopyWithinMicroLimit({
        organizationId: ORG_CANNABIS,
        tiers: [{ tierId: 'rack-full', areaPerTierSqCm: 8_000_001 }],
      }),
    ).toThrowError(DomainRuleError);
  });

  it('catches vertical stacking excess (3 tiers x 3,000,000 cm² = 9,000,000 cm²) and ignores inactive tiers', () => {
    const stackedViolation = evaluateCanopyUtilization({
      organizationId: ORG_CANNABIS,
      tiers: [
        {
          tierId: 'vertical-rack',
          roomCode: 'FLOWER-1',
          areaPerTierSqCm: 3_000_000,
          stackedTierCount: 3,
          isActive: true,
        },
        {
          tierId: 'decommissioned-rack',
          roomCode: 'STORAGE',
          areaPerTierSqCm: 5_000_000,
          stackedTierCount: 2,
          isActive: false,
        },
      ],
    });

    expect(stackedViolation.exceedsLimit).toBe(true);
    expect(stackedViolation.totalActiveAreaSqCm).toBe(9_000_000);
    expect(stackedViolation.totalActiveAreaSqm).toBe(900);
    expect(stackedViolation.excessAreaSqCm).toBe(1_000_000);
    expect(stackedViolation.utilizationBps).toBe(11_250);
    expect(stackedViolation.utilizationPct).toBe(112.5);
  });

  it('enforces conditional tier geometry invariants and rejects invalid/conflicting dimensions', () => {
    // Matching areaPerTierSqCm and lengthCm * widthCm passes
    const matching = assertCanopyWithinMicroLimit({
      organizationId: ORG_CANNABIS,
      tiers: [
        {
          tierId: 'consistent-tier',
          areaPerTierSqCm: 500_000,
          lengthCm: 1000,
          widthCm: 500,
        },
      ],
    });
    expect(matching.totalActiveAreaSqCm).toBe(500_000);

    // Conflicting areaPerTierSqCm vs lengthCm * widthCm fails closed
    expect(() =>
      evaluateCanopyUtilization({
        organizationId: ORG_CANNABIS,
        tiers: [
          {
            tierId: 'conflict-tier',
            areaPerTierSqCm: 600_000,
            lengthCm: 1000,
            widthCm: 500,
          },
        ],
      }),
    ).toThrowError(/conflicting areaPerTierSqCm/);

    // Missing all geometry fields fails closed
    expect(() =>
      evaluateCanopyUtilization({
        organizationId: ORG_CANNABIS,
        tiers: [{ tierId: 'empty-tier' }],
      }),
    ).toThrowError(/must specify areaPerTierSqCm or both lengthCm and widthCm/);

    // Partial dimensions fail closed
    expect(() =>
      evaluateCanopyUtilization({
        organizationId: ORG_CANNABIS,
        tiers: [{ tierId: 'partial-tier', lengthCm: 100 }],
      }),
    ).toThrowError(/both lengthCm and widthCm/);

    // Negative or non-integer geometry fails closed
    expect(() =>
      evaluateCanopyUtilization({
        organizationId: ORG_CANNABIS,
        tiers: [{ tierId: 'neg-tier', areaPerTierSqCm: -10 }],
      }),
    ).toThrowError(DomainRuleError);

    expect(() =>
      evaluateCanopyUtilization({
        organizationId: ORG_CANNABIS,
        tiers: [{ tierId: 'float-tier', areaPerTierSqCm: 123.45 }],
      }),
    ).toThrowError(DomainRuleError);
  });

  it('allows stricter internal maxCanopySqCm cap but rejects statutory ceiling relaxation (> 8,000,000 cm²)', () => {
    const stricter = assertCanopyWithinMicroLimit(
      {
        organizationId: ORG_CANNABIS,
        tiers: [{ tierId: 't1', areaPerTierSqCm: 6_000_000 }],
      },
      { maxCanopySqCm: 6_000_000 },
    );
    expect(stricter.allowed).toBe(true);
    expect(stricter.maxCanopySqCm).toBe(6_000_000);
    expect(stricter.maxCanopySqm).toBe(600);

    expect(() =>
      evaluateCanopyUtilization(
        {
          organizationId: ORG_CANNABIS,
          tiers: [{ tierId: 't1', areaPerTierSqCm: 6_000_001 }],
        },
        { maxCanopySqCm: 6_000_000 },
      ).allowed,
    ).not.toThrow();

    expect(
      evaluateCanopyUtilization(
        {
          organizationId: ORG_CANNABIS,
          tiers: [{ tierId: 't1', areaPerTierSqCm: 6_000_001 }],
        },
        { maxCanopySqCm: 6_000_000 },
      ).allowed,
    ).toBe(false);

    for (const invalidCap of [0, -1, 8_000_001]) {
      expect(() =>
        evaluateCanopyUtilization(
          { organizationId: ORG_CANNABIS, tiers: [] },
          { maxCanopySqCm: invalidCap },
        ),
      ).toThrowError(DomainRuleError);
    }
  });

  it('rejects duplicate tierIds and cross-organization tiers', () => {
    expect(() =>
      evaluateCanopyUtilization({
        organizationId: ORG_CANNABIS,
        tiers: [
          { tierId: 'dup-tier', areaPerTierSqCm: 1000 },
          { tierId: 'dup-tier', areaPerTierSqCm: 2000 },
        ],
      }),
    ).toThrowError(/Duplicate canopy tierId/);

    expect(() =>
      evaluateCanopyUtilization({
        organizationId: ORG_CANNABIS,
        tiers: [
          {
            tierId: 'cross-org-tier',
            organizationId: ORG_OTHER,
            areaPerTierSqCm: 1000,
          },
        ],
      }),
    ).toThrowError(/belongs to/);
  });
});
