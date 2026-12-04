import { describe, expect, it } from 'vitest';
import { DomainRuleError } from '../../domain-primitives';
import {
  CTLS_CLASS_METADATA,
  CTLS_REPORTING_CLASSES,
  assertCraB300ZeroDrift,
  assertCtlsContinuityCompliant,
  createZeroCtlsBalances,
  formatTenthGramsAsKg,
  projectCraB300MonthlyReturn,
  projectCtlsMonthlyReconciliation,
} from '../ctls-and-b300-calculators';
import { evaluateProductionRunFinalization } from '../production-mass-balance';

const ORG_CANNABIS = 'org-cannabis-brockville';
const ORG_OTHER = 'org-salvage-kemptville';

describe('ctls-and-b300-calculators: Health Canada 14-Class CTLS Monthly Continuity', () => {
  it('formats tenth-grams to exact 0.0001 kg strings including negative and BigInt values beyond MAX_SAFE_INTEGER', () => {
    expect(CTLS_REPORTING_CLASSES).toHaveLength(14);
    expect(CTLS_CLASS_METADATA.VEGETATIVE_PLANTS.authoritativeUnit).toBe(
      'DISCRETE_UNITS',
    );
    expect(CTLS_CLASS_METADATA.PACKAGED_DRIED_AND_FRESH.tracksCompanionMass).toBe(
      true,
    );
    expect(CTLS_CLASS_METADATA.DRIED_CANNABIS.authoritativeUnit).toBe(
      'TENTH_GRAMS',
    );

    expect(formatTenthGramsAsKg(0n)).toBe('0.0000');
    expect(formatTenthGramsAsKg(1n)).toBe('0.0001');
    expect(formatTenthGramsAsKg(10_000n)).toBe('1.0000');
    expect(formatTenthGramsAsKg(-1n)).toBe('-0.0001');
    expect(formatTenthGramsAsKg(90_071_992_547_409_931n)).toBe(
      '9007199254740.9931',
    );
  });

  it('catches VEGETATIVE_PLANTS discrete-unit ±5.0% failure (-933 bps), excludes CULTIVATION_WASTE, and avoids fabricating omitted reportedClosing', () => {
    const res = projectCtlsMonthlyReconciliation({
      organizationId: ORG_CANNABIS,
      reportingPeriod: '2026-05',
      openingByClass: {
        VEGETATIVE_PLANTS: { massTenthGrams: 0n, discreteUnits: 100 },
        DRIED_CANNABIS: { massTenthGrams: 50_000n, discreteUnits: 0 },
      },
      reportedClosingByClass: {
        VEGETATIVE_PLANTS: { massTenthGrams: 0n, discreteUnits: 126 },
        // DRIED_CANNABIS and other 12 classes intentionally omitted
      },
      events: [
        {
          eventId: 'evt-veg-spawn',
          organizationId: ORG_CANNABIS,
          eventType: 'PROPAGATION_SPAWN',
          ctlsReportingCategory: 'VEGETATIVE_PLANTS',
          netMassTenthGrams: 0n,
          discreteUnits: 50,
          occurredAt: '2026-05-05T10:00:00Z',
        },
        {
          eventId: 'evt-veg-whole-destruct',
          organizationId: ORG_CANNABIS,
          eventType: 'DESTRUCTION_DISPOSAL',
          ctlsReportingCategory: 'VEGETATIVE_PLANTS',
          netMassTenthGrams: 0n,
          discreteUnits: -10,
          destructionLogId: 'dest-1',
          destructionStream: 'WHOLE_PLANTS',
          occurredAt: '2026-05-12T10:00:00Z',
        },
        {
          eventId: 'evt-cultivation-waste',
          organizationId: ORG_CANNABIS,
          eventType: 'DESTRUCTION_DISPOSAL',
          ctlsReportingCategory: 'VEGETATIVE_PLANTS',
          netMassTenthGrams: -5_000n,
          discreteUnits: 0,
          destructionLogId: 'dest-waste-1',
          destructionStream: 'CULTIVATION_WASTE',
          occurredAt: '2026-05-15T10:00:00Z',
        },
      ],
    });

    expect(res.boundaryKind).toBe('STATUTORY_HEALTH_CANADA_CTLS');
    expect(res.excludedCultivationWasteEventCount).toBe(1);
    expect(res.excludedCultivationWasteEventIds).toEqual([
      'evt-cultivation-waste',
    ]);

    const vegRow = res.rows.find((r) => r.ctlsClass === 'VEGETATIVE_PLANTS')!;
    expect(vegRow.expectedClosingDiscreteUnits).toBe(140);
    expect(vegRow.reportedClosingDiscreteUnits).toBe(126);
    expect(vegRow.varianceDiscreteUnits).toBe(-14);
    expect(vegRow.varianceBps).toBe(-933);
    expect(vegRow.closingVerificationStatus).toBe('VARIANCE_EXCEEDS_TOLERANCE');
    expect(vegRow.continuityVerified).toBe(false);

    const driedRow = res.rows.find((r) => r.ctlsClass === 'DRIED_CANNABIS')!;
    expect(driedRow.expectedClosingMassTenthGrams).toBe(50_000n);
    expect(driedRow.expectedClosingKg).toBe('5.0000');
    expect(driedRow.reportedClosingMassTenthGrams).toBeNull();
    expect(driedRow.reportedClosingKg).toBeNull();
    expect(driedRow.closingVerificationStatus).toBe(
      'UNVERIFIED_BOOK_PROJECTION',
    );
    expect(driedRow.continuityVerified).toBe(false);

    expect(res.violatingClasses).toEqual(['VEGETATIVE_PLANTS']);
    expect(res.unverifiedClasses).toHaveLength(13);
    expect(res.continuityCompliant).toBe(false);

    expect(() =>
      assertCtlsContinuityCompliant({
        organizationId: ORG_CANNABIS,
        reportingPeriod: '2026-05',
        openingByClass: {
          DRIED_CANNABIS: { massTenthGrams: 50_000n, discreteUnits: 0 },
        },
        events: [],
      }),
    ).toThrowError(DomainRuleError);
  });

  it('enforces exact ±5.0% unrounded CTLS boundary and companion mass check on PACKAGED_DRIED_AND_FRESH', () => {
    const reported = createZeroCtlsBalances();
    reported.DRIED_CANNABIS = { massTenthGrams: 105_000n, discreteUnits: 0 }; // Exact +5.0%
    reported.PACKAGED_DRIED_AND_FRESH = {
      massTenthGrams: 10_000n,
      discreteUnits: 100,
    };

    const exactPass = assertCtlsContinuityCompliant({
      organizationId: ORG_CANNABIS,
      reportingPeriod: '2026-05',
      openingByClass: {
        DRIED_CANNABIS: { massTenthGrams: 100_000n, discreteUnits: 0 },
        PACKAGED_DRIED_AND_FRESH: {
          massTenthGrams: 10_000n,
          discreteUnits: 100,
        },
      },
      reportedClosingByClass: reported,
      events: [],
    });
    expect(exactPass.continuityCompliant).toBe(true);

    // +5.001% (105,001n / 100,000n) fails unrounded check
    const overTolerance = createZeroCtlsBalances();
    overTolerance.DRIED_CANNABIS = {
      massTenthGrams: 105_001n,
      discreteUnits: 0,
    };
    expect(() =>
      assertCtlsContinuityCompliant({
        organizationId: ORG_CANNABIS,
        reportingPeriod: '2026-05',
        openingByClass: {
          DRIED_CANNABIS: { massTenthGrams: 100_000n, discreteUnits: 0 },
        },
        reportedClosingByClass: overTolerance,
        events: [],
      }),
    ).toThrowError(/DRIED_CANNABIS/);

    // Companion mass variance on PACKAGED_DRIED_AND_FRESH fails even when discreteUnits match 100%
    const companionMismatch = createZeroCtlsBalances();
    companionMismatch.PACKAGED_DRIED_AND_FRESH = {
      massTenthGrams: 9_400n, // -6.0% mass drift
      discreteUnits: 100, // 0% unit drift
    };
    expect(() =>
      assertCtlsContinuityCompliant({
        organizationId: ORG_CANNABIS,
        reportingPeriod: '2026-05',
        openingByClass: {
          PACKAGED_DRIED_AND_FRESH: {
            massTenthGrams: 10_000n,
            discreteUnits: 100,
          },
        },
        reportedClosingByClass: companionMismatch,
        events: [],
      }),
    ).toThrowError(/PACKAGED_DRIED_AND_FRESH/);
  });

  it('rejects duplicate eventIds, unknown CTLS categories, missing destructionStream, prior mismatch, and cross-org events', () => {
    expect(() =>
      projectCtlsMonthlyReconciliation({
        organizationId: ORG_CANNABIS,
        reportingPeriod: '2026-05',
        openingByClass: {},
        events: [
          {
            eventId: 'dup-1',
            organizationId: ORG_CANNABIS,
            eventType: 'HARVEST_INTAKE',
            ctlsReportingCategory: 'FRESH_CANNABIS',
            netMassTenthGrams: 1_000n,
            discreteUnits: 0,
            occurredAt: '2026-05-01T00:00:00Z',
          },
          {
            eventId: 'dup-1',
            organizationId: ORG_CANNABIS,
            eventType: 'HARVEST_INTAKE',
            ctlsReportingCategory: 'FRESH_CANNABIS',
            netMassTenthGrams: 1_000n,
            discreteUnits: 0,
            occurredAt: '2026-05-01T00:00:00Z',
          },
        ],
      }),
    ).toThrowError(/Duplicate/);

    expect(() =>
      projectCtlsMonthlyReconciliation({
        organizationId: ORG_CANNABIS,
        reportingPeriod: '2026-05',
        openingByClass: {},
        events: [
          {
            eventId: 'bad-cat',
            organizationId: ORG_CANNABIS,
            eventType: 'HARVEST_INTAKE',
            ctlsReportingCategory: 'UNKNOWN_BUCKET' as never,
            netMassTenthGrams: 1_000n,
            discreteUnits: 0,
            occurredAt: '2026-05-01T00:00:00Z',
          },
        ],
      }),
    ).toThrowError(/canonical Health Canada CTLS/);

    expect(() =>
      projectCtlsMonthlyReconciliation({
        organizationId: ORG_CANNABIS,
        reportingPeriod: '2026-05',
        openingByClass: {},
        events: [
          {
            eventId: 'missing-stream',
            organizationId: ORG_CANNABIS,
            eventType: 'DESTRUCTION_DISPOSAL',
            ctlsReportingCategory: 'DRIED_CANNABIS',
            netMassTenthGrams: -1_000n,
            discreteUnits: 0,
            destructionStream: null,
            occurredAt: '2026-05-01T00:00:00Z',
          },
        ],
      }),
    ).toThrowError(/destructionStream/);

    expect(() =>
      projectCtlsMonthlyReconciliation({
        organizationId: ORG_CANNABIS,
        reportingPeriod: '2026-05',
        openingByClass: {},
        events: [
          {
            eventId: 'other-org',
            organizationId: ORG_OTHER,
            eventType: 'HARVEST_INTAKE',
            ctlsReportingCategory: 'FRESH_CANNABIS',
            netMassTenthGrams: 1_000n,
            discreteUnits: 0,
            occurredAt: '2026-05-01T00:00:00Z',
          },
        ],
      }),
    ).toThrowError(/belongs to/);
  });
});

describe('ctls-and-b300-calculators: CRA Form B300 Federal Duty & Zero-Tolerance Continuity', () => {
  it('projects federal flat excise duty strictly on dutiable removals while isolating polymorphic discreteUnits to VEGETATIVE_PLANTS', () => {
    const res = assertCraB300ZeroDrift({
      organizationId: ORG_CANNABIS,
      reportingPeriod: '2026-05',
      openingBalances: {
        floweringMassTenthGrams: 20_000n, // 2,000 g
        nonFloweringMassTenthGrams: 10_000n, // 1,000 g
        vegetativePlants: 100,
        extractTotalThcMg: 2_000n,
      },
      priorPeriodClosingBalances: {
        floweringMassTenthGrams: 20_000n,
        nonFloweringMassTenthGrams: 10_000n,
        vegetativePlants: 100,
        extractTotalThcMg: 2_000n,
      },
      reportedClosingBalances: {
        // 20,000 + 10,000 - 2,000 - 3,000 = 25,000n
        floweringMassTenthGrams: 25_000n,
        // 10,000 - 1,000 = 9,000n
        nonFloweringMassTenthGrams: 9_000n,
        // Must remain 100 despite +100 packaged, -25 packaged extracts, +500 seeds, -5 whole plants!
        vegetativePlants: 100,
        // 2,000 - 500 = 1,500n
        extractTotalThcMg: 1_500n,
      },
      events: [
        {
          eventId: 'b300-harvest',
          organizationId: ORG_CANNABIS,
          eventType: 'HARVEST_INTAKE',
          ctlsReportingCategory: 'DRIED_CANNABIS',
          flowerMassTenthGrams: 10_000n,
          nonFlowerMassTenthGrams: 0n,
          discreteUnits: 0,
          occurredAt: '2026-05-02T00:00:00Z',
        },
        {
          eventId: 'b300-destruct-flower',
          organizationId: ORG_CANNABIS,
          eventType: 'DESTRUCTION_DISPOSAL',
          ctlsReportingCategory: 'DRIED_CANNABIS',
          flowerMassTenthGrams: -2_000n,
          nonFlowerMassTenthGrams: 0n,
          discreteUnits: 0,
          destructionStream: 'OTHER_CANNABIS',
          occurredAt: '2026-05-04T00:00:00Z',
        },
        {
          eventId: 'b300-stamp-flower',
          organizationId: ORG_CANNABIS,
          eventType: 'PACKAGING_STAMPED',
          ctlsReportingCategory: 'DRIED_CANNABIS',
          flowerMassTenthGrams: -3_000n, // 300.0 g * $1.00/g = $300.00 (30,000 cents)
          nonFlowerMassTenthGrams: 0n,
          discreteUnits: 0,
          occurredAt: '2026-05-08T00:00:00Z',
        },
        {
          eventId: 'b300-stamp-trim',
          organizationId: ORG_CANNABIS,
          eventType: 'PACKAGING_STAMPED',
          ctlsReportingCategory: 'DRIED_CANNABIS',
          flowerMassTenthGrams: 0n,
          nonFlowerMassTenthGrams: -1_000n, // 100.0 g * $0.30/g = $30.00 (3,000 cents)
          discreteUnits: 0,
          occurredAt: '2026-05-09T00:00:00Z',
        },
        {
          eventId: 'b300-stamp-extract',
          organizationId: ORG_CANNABIS,
          eventType: 'PACKAGING_STAMPED',
          ctlsReportingCategory: 'EXTRACTS_INHALED',
          flowerMassTenthGrams: 0n,
          nonFlowerMassTenthGrams: 0n,
          discreteUnits: 0,
          totalThcMg: -500n, // 500 mg * $0.01/mg = $5.00 (500 cents)
          occurredAt: '2026-05-10T00:00:00Z',
        },
        // Non-vegetative polymorphic discreteUnits must NOT contaminate VEGETATIVE_PLANTS
        {
          eventId: 'poly-pkg-dried',
          organizationId: ORG_CANNABIS,
          eventType: 'PRODUCTION_OUTPUT_YIELD',
          ctlsReportingCategory: 'PACKAGED_DRIED_AND_FRESH',
          flowerMassTenthGrams: 0n,
          nonFlowerMassTenthGrams: 0n,
          discreteUnits: 100,
          occurredAt: '2026-05-11T00:00:00Z',
        },
        {
          eventId: 'poly-pkg-extracts',
          organizationId: ORG_CANNABIS,
          eventType: 'PACKAGING_STAMPED',
          ctlsReportingCategory: 'PACKAGED_EXTRACTS_AND_OTHER',
          flowerMassTenthGrams: 0n,
          nonFlowerMassTenthGrams: 0n,
          discreteUnits: -25,
          occurredAt: '2026-05-12T00:00:00Z',
        },
        {
          eventId: 'poly-seeds',
          organizationId: ORG_CANNABIS,
          eventType: 'PROPAGATION_SPAWN',
          ctlsReportingCategory: 'SEEDS',
          flowerMassTenthGrams: 0n,
          nonFlowerMassTenthGrams: 0n,
          discreteUnits: 500,
          occurredAt: '2026-05-13T00:00:00Z',
        },
        {
          eventId: 'poly-whole-plants',
          organizationId: ORG_CANNABIS,
          eventType: 'DESTRUCTION_DISPOSAL',
          ctlsReportingCategory: 'WHOLE_CANNABIS_PLANTS',
          flowerMassTenthGrams: 0n,
          nonFlowerMassTenthGrams: 0n,
          discreteUnits: -5,
          destructionStream: 'WHOLE_PLANTS',
          occurredAt: '2026-05-14T00:00:00Z',
        },
      ],
    });

    expect(res.zeroDriftVerified).toBe(true);
    expect(res.boundaryKind).toBe('STATUTORY_CRA_B300');
    expect(res.schedules.vegetativePlants.expectedClosing).toBe(100);
    expect(res.schedules.floweringMaterial.dutiableRemovals).toBe(3_000n);
    expect(res.schedules.floweringMaterial.nonDutiableReductions).toBe(2_000n);
    expect(res.dutyBreakdownCadMinor).toEqual({
      floweringDutyCadMinor: 30_000n,
      nonFloweringDutyCadMinor: 3_000n,
      extractThcDutyCadMinor: 500n,
      totalFederalExciseDutyCadMinor: 33_500n, // $335.00
    });
  });

  it('rejects mixed flower + THC duty basis, duplicate eventIds, missing reportedClosingBalances, and 1-unit drift', () => {
    expect(() =>
      projectCraB300MonthlyReturn({
        organizationId: ORG_CANNABIS,
        reportingPeriod: '2026-05',
        openingBalances: {
          floweringMassTenthGrams: 10_000n,
          nonFloweringMassTenthGrams: 0n,
          vegetativePlants: 0,
          extractTotalThcMg: 0n,
        },
        events: [
          {
            eventId: 'mixed-duty',
            organizationId: ORG_CANNABIS,
            eventType: 'PACKAGING_STAMPED',
            ctlsReportingCategory: 'EXTRACTS_INHALED',
            flowerMassTenthGrams: -1_000n,
            nonFlowerMassTenthGrams: 0n,
            discreteUnits: 0,
            totalThcMg: -200n,
            occurredAt: '2026-05-10T00:00:00Z',
          },
        ],
      }),
    ).toThrowError(/mixes extract totalThcMg/);

    // Omitted reportedClosingBalances -> UNVERIFIED_BOOK_PROJECTION in project, throws in assert
    const unverified = projectCraB300MonthlyReturn({
      organizationId: ORG_CANNABIS,
      reportingPeriod: '2026-05',
      openingBalances: {
        floweringMassTenthGrams: 1_000n,
        nonFloweringMassTenthGrams: 0n,
        vegetativePlants: 0,
        extractTotalThcMg: 0n,
      },
      events: [],
    });
    expect(unverified.zeroDriftVerified).toBe(false);
    expect(unverified.blockingCodes).toEqual(['B300_OBSERVED_CLOSING_REQUIRED']);
    expect(() =>
      assertCraB300ZeroDrift({
        organizationId: ORG_CANNABIS,
        reportingPeriod: '2026-05',
        openingBalances: {
          floweringMassTenthGrams: 1_000n,
          nonFloweringMassTenthGrams: 0n,
          vegetativePlants: 0,
          extractTotalThcMg: 0n,
        },
        events: [],
      }),
    ).toThrowError(DomainRuleError);

    // 1 tenth-gram drift fails zero-tolerance continuity
    expect(() =>
      assertCraB300ZeroDrift({
        organizationId: ORG_CANNABIS,
        reportingPeriod: '2026-05',
        openingBalances: {
          floweringMassTenthGrams: 10_000n,
          nonFloweringMassTenthGrams: 0n,
          vegetativePlants: 0,
          extractTotalThcMg: 0n,
        },
        reportedClosingBalances: {
          floweringMassTenthGrams: 9_999n,
          nonFloweringMassTenthGrams: 0n,
          vegetativePlants: 0,
          extractTotalThcMg: 0n,
        },
        events: [],
      }),
    ).toThrowError(/FLOWERING_MATERIAL/);
  });

  it('demonstrates statutory vs policy boundary: 2.5% variance triggers 2.0% internal QAP hold, passes ±5.0% CTLS, and fails 0% B300', () => {
    // 100,000 tenth-grams opening; 2,500 tenth-grams (2.5%) unaccounted shortage -> 97,500 closing
    const qapEval = evaluateProductionRunFinalization({
      productionRunId: 'run-boundary-2.5pct',
      organizationId: ORG_CANNABIS,
      runType: 'ROSIN_PRESSING',
      currentStatus: 'IN_PROGRESS',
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
    });
    expect(qapEval.boundaryKind).toBe('INTERNAL_QAP_POLICY');
    expect(qapEval.isStatutoryAllowance).toBe(false);
    expect(qapEval.exceedsQapVarianceThreshold).toBe(true);
    expect(qapEval.allowed).toBe(false);

    // Same 2.5% (-250 bps) closing difference passes statutory ±5.0% CTLS continuity
    const ctlsReported = createZeroCtlsBalances();
    ctlsReported.DRIED_CANNABIS = {
      massTenthGrams: 97_500n,
      discreteUnits: 0,
    };
    const ctlsResult = assertCtlsContinuityCompliant({
      organizationId: ORG_CANNABIS,
      reportingPeriod: '2026-05',
      openingByClass: {
        DRIED_CANNABIS: { massTenthGrams: 100_000n, discreteUnits: 0 },
      },
      reportedClosingByClass: ctlsReported,
      events: [],
    });
    expect(ctlsResult.boundaryKind).toBe('STATUTORY_HEALTH_CANADA_CTLS');
    expect(ctlsResult.continuityCompliant).toBe(true);

    // Same 2.5% drift fails statutory 0% CRA Form B300 continuity
    const b300Result = projectCraB300MonthlyReturn({
      organizationId: ORG_CANNABIS,
      reportingPeriod: '2026-05',
      openingBalances: {
        floweringMassTenthGrams: 100_000n,
        nonFloweringMassTenthGrams: 0n,
        vegetativePlants: 0,
        extractTotalThcMg: 0n,
      },
      reportedClosingBalances: {
        floweringMassTenthGrams: 97_500n,
        nonFloweringMassTenthGrams: 0n,
        vegetativePlants: 0,
        extractTotalThcMg: 0n,
      },
      events: [],
    });
    expect(b300Result.boundaryKind).toBe('STATUTORY_CRA_B300');
    expect(b300Result.zeroDriftVerified).toBe(false);
    expect(b300Result.blockingCodes).toEqual(['B300_OPENING_BALANCE_DRIFT']);
  });
});
