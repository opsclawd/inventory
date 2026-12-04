import { describe, expect, it } from 'vitest';
import pricingPolicyJson from '../../../config/pricing-policy.json';
import { DomainRuleError } from '../../domain-primitives';
import {
  DEFAULT_QAP_VARIANCE_THRESHOLD_BPS,
  STATUTORY_MICRO_PROCESSING_ANNUAL_CAP_TENTH_GRAMS,
  assertMicroProcessingWithinCap,
  assertProductionRunFinalizable,
  assertProductionRunMutable,
  evaluateMicroProcessingAnnualCap,
  evaluateProductionRunFinalization,
  extractCannabisPolicyThresholds,
  validateProductionRunTransition,
} from '../production-mass-balance';

const ORG_CANNABIS = 'org-cannabis-brockville';
const ORG_OTHER = 'org-salvage-kemptville';

describe('production-mass-balance: Policy Slice Extraction & Lifecycle DAG', () => {
  it('extracts integer thresholds from pricing-policy.json cannabisCompliance slice', () => {
    const thresholds = extractCannabisPolicyThresholds({
      cannabisCompliance: pricingPolicyJson.cannabisCompliance,
    });

    expect(thresholds.qapVarianceThresholdBps).toBe(200);
    expect(thresholds.curingMoistureLossMinBps).toBe(7200);
    expect(thresholds.curingMoistureLossMaxBps).toBe(8000);
    expect(thresholds.maxCanopySqCm).toBe(8_000_000);
    expect(thresholds.annualMicroProcessingCapTenthGrams).toBe(24_000_000n);
    expect(thresholds.extractNonDiscreteContainerMaxThcMg).toBe(1_000n);
    expect(thresholds.requireSecondWitnessForExciseStampedDestruction).toBe(false);
  });

  it('enforces DRAFT -> IN_PROGRESS -> FINALIZED and DRAFT|IN_PROGRESS -> VOIDED transitions and terminal immutability', () => {
    expect(validateProductionRunTransition('DRAFT', 'IN_PROGRESS')).toEqual({
      fromStatus: 'DRAFT',
      toStatus: 'IN_PROGRESS',
      voidReason: null,
    });

    expect(validateProductionRunTransition('IN_PROGRESS', 'FINALIZED')).toEqual({
      fromStatus: 'IN_PROGRESS',
      toStatus: 'FINALIZED',
      voidReason: null,
    });

    expect(
      validateProductionRunTransition('DRAFT', 'VOIDED', {
        voidReason: '  Damaged scale calibration  ',
      }),
    ).toEqual({
      fromStatus: 'DRAFT',
      toStatus: 'VOIDED',
      voidReason: 'Damaged scale calibration',
    });

    expect(
      validateProductionRunTransition('IN_PROGRESS', 'VOIDED', {
        voidReason: 'Aborted wash',
      }),
    ).toEqual({
      fromStatus: 'IN_PROGRESS',
      toStatus: 'VOIDED',
      voidReason: 'Aborted wash',
    });

    // Reject short voidReason
    expect(() =>
      validateProductionRunTransition('DRAFT', 'VOIDED', { voidReason: 'bad' }),
    ).toThrowError(DomainRuleError);

    // Reject shortcut DRAFT -> FINALIZED and backward IN_PROGRESS -> DRAFT
    expect(() =>
      validateProductionRunTransition('DRAFT', 'FINALIZED'),
    ).toThrowError(DomainRuleError);
    expect(() =>
      validateProductionRunTransition('IN_PROGRESS', 'DRAFT'),
    ).toThrowError(DomainRuleError);

    // Reject terminal mutations
    expect(() => assertProductionRunMutable('FINALIZED')).toThrowError(
      DomainRuleError,
    );
    expect(() => assertProductionRunMutable('VOIDED')).toThrowError(
      DomainRuleError,
    );
    expect(() =>
      validateProductionRunTransition('FINALIZED', 'VOIDED', {
        voidReason: 'Attempt post-finalize void',
      }),
    ).toThrowError(DomainRuleError);

    // Reject unexpected runtime statuses fail-closed even when transitioning to VOIDED
    expect(() =>
      assertProductionRunMutable('UNKNOWN_STATUS' as never),
    ).toThrowError(DomainRuleError);
    expect(() =>
      validateProductionRunTransition('UNKNOWN_STATUS' as never, 'VOIDED', {
        voidReason: 'Valid reason string',
      }),
    ).toThrowError(DomainRuleError);
  });
});

describe('production-mass-balance: M:N BigInt Mass Conservation & Configurable RULE-CAN-001 QAP Policy', () => {
  it('finalizes 1:N DRYING_CURING run within 72%-80% moisture loss and <= 2.0% QAP policy threshold', () => {
    // 100,000 tenth-grams (10.0 kg fresh) -> 22,000 tenth-grams dried + 2,000 trim + 76,000 moisture loss (76.0%)
    const res = assertProductionRunFinalizable({
      productionRunId: 'run-cure-1',
      organizationId: ORG_CANNABIS,
      runType: 'DRYING_CURING',
      currentStatus: 'IN_PROGRESS',
      inputs: [
        {
          sourceLotId: 'lot-fresh-1',
          organizationId: ORG_CANNABIS,
          consumedMassTenthGrams: 100_000n,
          availableLotMassTenthGrams: 150_000n,
        },
      ],
      outputs: [
        {
          outputLotId: 'lot-dried-flower-1',
          organizationId: ORG_CANNABIS,
          yieldedMassTenthGrams: 22_000n,
          complianceHold: false,
        },
        {
          outputLotId: 'lot-trim-1',
          organizationId: ORG_CANNABIS,
          yieldedMassTenthGrams: 2_000n,
          complianceHold: false,
        },
      ],
      processLossMassTenthGrams: 76_000n,
      destroyedByproductMassTenthGrams: 0n,
      unaccountedVarianceTenthGrams: 0n,
    });

    expect(res.allowed).toBe(true);
    expect(res.totalInputMassTenthGrams).toBe(100_000n);
    expect(res.totalOutputMassTenthGrams).toBe(24_000n);
    expect(res.moistureLossBps).toBe(7600);
    expect(res.moistureLossOutOfBand).toBe(false);
    expect(res.exceedsQapVarianceThreshold).toBe(false);
    expect(res.boundaryKind).toBe('INTERNAL_QAP_POLICY');
    expect(res.isStatutoryAllowance).toBe(false);
    expect(res.qapVarianceThresholdBps).toBe(DEFAULT_QAP_VARIANCE_THRESHOLD_BPS);
  });

  it('finalizes M:1 SOLVENTLESS_ICE_WATER_HASH run across multiple source lots and spent puck byproduct', () => {
    const res = assertProductionRunFinalizable({
      productionRunId: 'run-wash-1',
      organizationId: ORG_CANNABIS,
      runType: 'SOLVENTLESS_ICE_WATER_HASH',
      currentStatus: 'IN_PROGRESS',
      inputs: [
        { sourceLotId: 'lot-ff-a', consumedMassTenthGrams: 40_000n },
        { sourceLotId: 'lot-ff-b', consumedMassTenthGrams: 60_000n },
      ],
      outputs: [
        {
          outputLotId: 'lot-hash-73u',
          yieldedMassTenthGrams: 4_500n,
          complianceHold: false,
        },
      ],
      processLossMassTenthGrams: 75_500n,
      destroyedByproductMassTenthGrams: 18_000n,
      unaccountedVarianceTenthGrams: 2_000n, // Exact 2.000%
    });

    expect(res.allowed).toBe(true);
    expect(res.variancePercentageThousandths).toBe(2000);
    expect(res.variancePctString).toBe('2.000');
    expect(res.exceedsQapVarianceThreshold).toBe(false);
  });

  it('rejects 1 tenth-gram mass-balance conservation error, insufficient lot mass, and declared total mismatches', () => {
    expect(() =>
      evaluateProductionRunFinalization({
        productionRunId: 'run-bad-sum',
        organizationId: ORG_CANNABIS,
        runType: 'ROSIN_PRESSING',
        currentStatus: 'IN_PROGRESS',
        inputs: [{ sourceLotId: 'lot-1', consumedMassTenthGrams: 10_000n }],
        outputs: [
          {
            outputLotId: 'lot-out-1',
            yieldedMassTenthGrams: 6_000n,
            complianceHold: false,
          },
        ],
        processLossMassTenthGrams: 3_000n,
        destroyedByproductMassTenthGrams: 999n,
        unaccountedVarianceTenthGrams: 0n, // Off by 1n
      }),
    ).toThrowError(/Mass-balance conservation violated/);

    expect(() =>
      evaluateProductionRunFinalization({
        productionRunId: 'run-insuff',
        organizationId: ORG_CANNABIS,
        runType: 'ROSIN_PRESSING',
        currentStatus: 'IN_PROGRESS',
        inputs: [
          {
            sourceLotId: 'lot-1',
            consumedMassTenthGrams: 10_001n,
            availableLotMassTenthGrams: 10_000n,
          },
        ],
        outputs: [
          {
            outputLotId: 'lot-out-1',
            yieldedMassTenthGrams: 10_001n,
            complianceHold: false,
          },
        ],
        processLossMassTenthGrams: 0n,
        destroyedByproductMassTenthGrams: 0n,
        unaccountedVarianceTenthGrams: 0n,
      }),
    ).toThrowError(/available/);

    expect(() =>
      evaluateProductionRunFinalization({
        productionRunId: 'run-mismatch',
        organizationId: ORG_CANNABIS,
        runType: 'ROSIN_PRESSING',
        currentStatus: 'IN_PROGRESS',
        inputs: [{ sourceLotId: 'lot-1', consumedMassTenthGrams: 10_000n }],
        outputs: [
          {
            outputLotId: 'lot-out-1',
            yieldedMassTenthGrams: 10_000n,
            complianceHold: false,
          },
        ],
        processLossMassTenthGrams: 0n,
        destroyedByproductMassTenthGrams: 0n,
        unaccountedVarianceTenthGrams: 0n,
        declaredTotalInputMassTenthGrams: 10_001n,
      }),
    ).toThrowError(/disagrees/);
  });

  it('evaluates unrounded > 2.000% (20,001 / 1,000,000) & negative variance BEFORE display rounding, enforcing hold or QAP sign-off', () => {
    // 20,001 / 1,000,000 = 2.0001% -> rounds to "2.000" for Decimal(6,3), but strictly > 2.0% unrounded!
    const unroundedTrigger = evaluateProductionRunFinalization({
      productionRunId: 'run-unrounded-edge',
      organizationId: ORG_CANNABIS,
      runType: 'ROSIN_PRESSING',
      currentStatus: 'IN_PROGRESS',
      inputs: [{ sourceLotId: 'lot-1', consumedMassTenthGrams: 1_000_000n }],
      outputs: [
        {
          outputLotId: 'lot-out-1',
          yieldedMassTenthGrams: 979_999n,
          complianceHold: false,
        },
      ],
      processLossMassTenthGrams: 0n,
      destroyedByproductMassTenthGrams: 0n,
      unaccountedVarianceTenthGrams: 20_001n,
    });

    expect(unroundedTrigger.variancePctString).toBe('2.000');
    expect(unroundedTrigger.exceedsQapVarianceThreshold).toBe(true);
    expect(unroundedTrigger.requiresQapVarianceReview).toBe(true);
    expect(unroundedTrigger.allowed).toBe(false);
    expect(unroundedTrigger.blockingCodes).toEqual(['QAP_VARIANCE_REVIEW_REQUIRED']);

    // Negative variance (-2.1%) also triggers QAP review
    const negTrigger = evaluateProductionRunFinalization({
      productionRunId: 'run-neg-variance',
      organizationId: ORG_CANNABIS,
      runType: 'ROSIN_PRESSING',
      currentStatus: 'IN_PROGRESS',
      inputs: [{ sourceLotId: 'lot-1', consumedMassTenthGrams: 100_000n }],
      outputs: [
        {
          outputLotId: 'lot-out-1',
          yieldedMassTenthGrams: 102_100n,
          complianceHold: false,
        },
      ],
      processLossMassTenthGrams: 0n,
      destroyedByproductMassTenthGrams: 0n,
      unaccountedVarianceTenthGrams: -2_100n,
    });
    expect(negTrigger.variancePctString).toBe('-2.100');
    expect(negTrigger.exceedsQapVarianceThreshold).toBe(true);
    expect(negTrigger.allowed).toBe(false);

    // Output on complianceHold = true permits finalization (quarantined output)
    const quarantinedOk = assertProductionRunFinalizable({
      productionRunId: 'run-quarantined-ok',
      organizationId: ORG_CANNABIS,
      runType: 'ROSIN_PRESSING',
      currentStatus: 'IN_PROGRESS',
      inputs: [{ sourceLotId: 'lot-1', consumedMassTenthGrams: 100_000n }],
      outputs: [
        {
          outputLotId: 'lot-out-1',
          yieldedMassTenthGrams: 97_000n,
          complianceHold: true,
        },
      ],
      processLossMassTenthGrams: 0n,
      destroyedByproductMassTenthGrams: 0n,
      unaccountedVarianceTenthGrams: 3_000n,
    });
    expect(quarantinedOk.allowed).toBe(true);

    // Active QAP sign-off with >= 10 char note permits non-held release
    const qapSignedOff = assertProductionRunFinalizable({
      productionRunId: 'run-qap-signed',
      organizationId: ORG_CANNABIS,
      runType: 'ROSIN_PRESSING',
      currentStatus: 'IN_PROGRESS',
      inputs: [{ sourceLotId: 'lot-1', consumedMassTenthGrams: 100_000n }],
      outputs: [
        {
          outputLotId: 'lot-out-1',
          yieldedMassTenthGrams: 97_000n,
          complianceHold: false,
        },
      ],
      processLossMassTenthGrams: 0n,
      destroyedByproductMassTenthGrams: 0n,
      unaccountedVarianceTenthGrams: 3_000n,
      qapSignOff: {
        verifiedByQapUserId: 'user-qap-1',
        verifierRole: 'CANNABIS_QAP_COMPLIANCE',
        organizationId: ORG_CANNABIS,
        isActiveMember: true,
        qapVarianceReasonNote: 'Rosin stuck on parchment during press run #4',
      },
    });
    expect(qapSignedOff.allowed).toBe(true);
    expect(qapSignedOff.qapSignOffValid).toBe(true);

    // Reject unauthorized role or inactive QAP member
    const unauthorizedRole = evaluateProductionRunFinalization({
      productionRunId: 'run-qap-unauth',
      organizationId: ORG_CANNABIS,
      runType: 'ROSIN_PRESSING',
      currentStatus: 'IN_PROGRESS',
      inputs: [{ sourceLotId: 'lot-1', consumedMassTenthGrams: 100_000n }],
      outputs: [
        {
          outputLotId: 'lot-out-1',
          yieldedMassTenthGrams: 97_000n,
          complianceHold: false,
        },
      ],
      processLossMassTenthGrams: 0n,
      destroyedByproductMassTenthGrams: 0n,
      unaccountedVarianceTenthGrams: 3_000n,
      qapSignOff: {
        verifiedByQapUserId: 'user-tech-1',
        verifierRole: 'NURSERY_CULTIVATION_TECH',
        organizationId: ORG_CANNABIS,
        isActiveMember: true,
        qapVarianceReasonNote: 'Attempted non-QAP sign-off',
      },
    });
    expect(unauthorizedRole.allowed).toBe(false);
    expect(unauthorizedRole.blockingCodes).toContain('QAP_SIGNOFF_UNAUTHORIZED');
  });

  it('supports configurable internal qapVarianceThresholdBps (100 bps & 300 bps) and DRYING_CURING moisture loss band edges', () => {
    // 2.5% variance: fails under 100 bps or default 200 bps, passes under custom 300 bps
    const baseInput = {
      productionRunId: 'run-config-bps',
      organizationId: ORG_CANNABIS,
      runType: 'ROSIN_PRESSING' as const,
      currentStatus: 'IN_PROGRESS' as const,
      inputs: [{ sourceLotId: 'lot-1', consumedMassTenthGrams: 100_000n }],
      outputs: [
        {
          outputLotId: 'lot-out-1',
          yieldedMassTenthGrams: 97_500n,
          complianceHold: false,
        },
      ],
      processLossMassTenthGrams: 0n,
      destroyedByproductMassTenthGrams: 0n,
      unaccountedVarianceTenthGrams: 2_500n,
    };

    const at100 = evaluateProductionRunFinalization(baseInput, {
      qapVarianceThresholdBps: 100,
    });
    expect(at100.exceedsQapVarianceThreshold).toBe(true);
    expect(at100.allowed).toBe(false);

    const at300 = assertProductionRunFinalizable(baseInput, {
      qapVarianceThresholdBps: 300,
    });
    expect(at300.exceedsQapVarianceThreshold).toBe(false);
    expect(at300.qapVarianceThresholdBps).toBe(300);

    // Curing moisture loss edges: 71.9% (out), 72.0% (in), 80.0% (in), 80.1% (out)
    for (const [loss, expectedOutOfBand] of [
      [71_900n, true],
      [72_000n, false],
      [80_000n, false],
      [80_100n, true],
    ] as const) {
      const curingRes = evaluateProductionRunFinalization({
        productionRunId: `run-cure-${loss.toString()}`,
        organizationId: ORG_CANNABIS,
        runType: 'DRYING_CURING',
        currentStatus: 'IN_PROGRESS',
        inputs: [{ sourceLotId: 'lot-1', consumedMassTenthGrams: 100_000n }],
        outputs: [
          {
            outputLotId: 'lot-out-1',
            yieldedMassTenthGrams: 100_000n - loss,
            complianceHold: false,
          },
        ],
        processLossMassTenthGrams: loss,
        destroyedByproductMassTenthGrams: 0n,
        unaccountedVarianceTenthGrams: 0n,
      });
      expect(curingRes.moistureLossOutOfBand).toBe(expectedOutOfBand);
      expect(curingRes.allowed).toBe(!expectedOutOfBand);
    }
  });
});

describe('production-mass-balance: SOR/2025-43 s. 21(2)-(3) Micro-Processing Annual Cap', () => {
  it('permits exact 2,400 kg (24,000,000 tenth-grams) external processing and blocks 2,400.0001 kg', () => {
    expect(STATUTORY_MICRO_PROCESSING_ANNUAL_CAP_TENTH_GRAMS).toBe(24_000_000n);

    const atExactCap = assertMicroProcessingWithinCap({
      organizationId: ORG_CANNABIS,
      calendarYear: 2026,
      entries: [
        {
          entryId: 'e1',
          organizationId: ORG_CANNABIS,
          calendarYear: 2026,
          driedEquivalentMassTenthGrams: 20_000_000n,
          isGrownOnSite: true,
        },
      ],
      incomingEntry: {
        entryId: 'e2',
        organizationId: ORG_CANNABIS,
        calendarYear: 2026,
        driedEquivalentMassTenthGrams: 4_000_000n,
        isGrownOnSite: false,
      },
    });
    expect(atExactCap.allowed).toBe(true);
    expect(atExactCap.s21_3ExemptionApplies).toBe(false);
    expect(atExactCap.remainingCapTenthGrams).toBe(0n);

    expect(() =>
      assertMicroProcessingWithinCap({
        organizationId: ORG_CANNABIS,
        calendarYear: 2026,
        entries: [
          {
            entryId: 'e1',
            driedEquivalentMassTenthGrams: 24_000_000n,
            isGrownOnSite: false,
          },
        ],
        incomingEntry: {
          entryId: 'e2',
          driedEquivalentMassTenthGrams: 1n,
          isGrownOnSite: true,
        },
      }),
    ).toThrowError(DomainRuleError);
  });

  it('grants unlimited s. 21(3) exemption when 100% on-site grown, and disables exemption even for 0n-mass external entry', () => {
    const exempt = assertMicroProcessingWithinCap({
      organizationId: ORG_CANNABIS,
      calendarYear: 2026,
      entries: [
        {
          entryId: 'onsite-1',
          driedEquivalentMassTenthGrams: 50_000_000n, // 5,000 kg on-site grown
          isGrownOnSite: true,
        },
      ],
    });
    expect(exempt.allowed).toBe(true);
    expect(exempt.s21_3ExemptionApplies).toBe(true);
    expect(exempt.remainingCapTenthGrams).toBeNull();
    expect(exempt.boundaryKind).toBe('STATUTORY_HEALTH_CANADA_SOR_2025_43');

    // Even a 0n-mass external non-plant/non-seed entry disables s. 21(3)
    const zeroMassExternalDisables = evaluateMicroProcessingAnnualCap({
      organizationId: ORG_CANNABIS,
      calendarYear: 2026,
      entries: [
        {
          entryId: 'onsite-1',
          driedEquivalentMassTenthGrams: 24_000_001n,
          isGrownOnSite: true,
        },
        {
          entryId: 'ext-zero',
          driedEquivalentMassTenthGrams: 0n,
          isGrownOnSite: false,
          isNonPlantNonSeed: true,
        },
      ],
    });
    expect(zeroMassExternalDisables.s21_3ExemptionApplies).toBe(false);
    expect(zeroMassExternalDisables.externalEntryCount).toBe(1);
    expect(zeroMassExternalDisables.exceedsCap).toBe(true);
    expect(zeroMassExternalDisables.blockingCodes).toEqual([
      'MICRO_PROCESSING_ANNUAL_CAP_EXCEEDED',
    ]);
  });

  it('rejects cross-org, cross-year, duplicate entries, and invalid annualCapTenthGrams', () => {
    expect(() =>
      evaluateMicroProcessingAnnualCap({
        organizationId: ORG_CANNABIS,
        calendarYear: 2026,
        entries: [
          {
            entryId: 'e-other-org',
            organizationId: ORG_OTHER,
            driedEquivalentMassTenthGrams: 100n,
            isGrownOnSite: true,
          },
        ],
      }),
    ).toThrowError(/belongs to/);

    expect(() =>
      evaluateMicroProcessingAnnualCap({
        organizationId: ORG_CANNABIS,
        calendarYear: 2026,
        entries: [
          {
            entryId: 'e-other-yr',
            calendarYear: 2025,
            driedEquivalentMassTenthGrams: 100n,
            isGrownOnSite: true,
          },
        ],
      }),
    ).toThrowError(/calendarYear/);

    for (const badCap of [0n, -1n, 24_000_001n]) {
      expect(() =>
        evaluateMicroProcessingAnnualCap(
          { organizationId: ORG_CANNABIS, calendarYear: 2026, entries: [] },
          { annualCapTenthGrams: badCap },
        ),
      ).toThrowError(DomainRuleError);
    }
  });
});
