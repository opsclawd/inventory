// @vitest-environment jsdom
import React from 'react';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import {
  CannabisLotStage,
  CannabisPathogenStatus,
  ExpenseCategory,
  OrganizationType,
  UserRole,
} from '@prisma/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import CannabisScoreboardPage from '@/app/(cannabis)/cannabis/scoreboard/page';
import { ScoreboardClient } from '@/app/(cannabis)/cannabis/scoreboard/scoreboard-client';
import { AuthError } from '@/modules/shared-ops/auth';
import { createAuthSessionContext } from '@/modules/shared-ops/auth/auth.contracts';
import type { BuyoutScoreboardSnapshot } from '../scoreboard.contracts';

const resolveAuthMock = vi.hoisted(() => vi.fn());

vi.mock('@/modules/shared-ops/auth', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/modules/shared-ops/auth')>();
  return {
    ...actual,
    resolveAuthSessionContext: resolveAuthMock,
  };
});

const ORG_CANNABIS = '22222222-2222-4222-8222-222222222222';
const ORG_SALVAGE = '11111111-1111-4111-8111-111111111111';
const QAP_USER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TECH_USER = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

function buildSnapshot(
  overrides?: Partial<BuyoutScoreboardSnapshot>,
): BuyoutScoreboardSnapshot {
  return {
    accessMode: 'FULL',
    organizationId: ORG_CANNABIS,
    organizationName: 'Brockville Cannabis Processing',
    healthCanadaLicenseNumber: 'LIC-BROCK-01',
    takeoverCutoffDate: '2027-10-31',
    takeoverCutoffEndExclusiveUtc: '2027-11-01T00:00:00.000Z',
    targetCureMoisturePctBps: 1150,
    targetCureMoistureToleranceBps: 100,
    excludedReversedRunCount: 0,
    excludedCompensatedZeroYieldCount: 0,
    diagnosticWarnings: [],
    primaryRooms: [
      {
        roomCode: 'ROOM_124',
        displayName: 'Room 124',
        isCanonicalRoom: true,
        fixtureCount: 40,
        canopySqFt: 800,
        plannedCyclesBeforeCutoff: 4,
        eligibleCycleCount: 2,
        postCutoffCycleCount: 1,
        inProgressCycleCount: 0,
        eligibleDryFlowerTenthGrams: '1400000',
        eligibleDryFlowerKg: '140.0000',
        eligibleTrimBiomassTenthGrams: '100000',
        eligibleTrimBiomassKg: '10.0000',
        postCutoffDryFlowerTenthGrams: '400000',
        postCutoffDryFlowerKg: '40.0000',
        avgDryKgPerCycle: '70.0000',
        avgGramsPerLightTenths: '17500',
        avgGramsPerSqFtTenths: '875',
        firstPassMicrobialSampleCount: 2,
        firstPassMicrobialPassCount: 2,
        firstPassMicrobialPassRateBps: 10_000,
        latestMicrobialPassRateBps: 10_000,
        avgThcPctBps: 2650,
        avgTerpenePctBps: 310,
        avgMoisturePctBps: 1150,
        moistureDeltaFromTargetBps: 0,
        isMoistureWithinTargetBand: true,
      },
      {
        roomCode: 'ROOM_115',
        displayName: 'Room 115',
        isCanonicalRoom: true,
        fixtureCount: 36,
        canopySqFt: 720,
        plannedCyclesBeforeCutoff: 4,
        eligibleCycleCount: 2,
        postCutoffCycleCount: 0,
        inProgressCycleCount: 0,
        eligibleDryFlowerTenthGrams: '1200000',
        eligibleDryFlowerKg: '120.0000',
        eligibleTrimBiomassTenthGrams: '0',
        eligibleTrimBiomassKg: '0.0000',
        postCutoffDryFlowerTenthGrams: '0',
        postCutoffDryFlowerKg: '0.0000',
        avgDryKgPerCycle: '60.0000',
        avgGramsPerLightTenths: '16667',
        avgGramsPerSqFtTenths: '833',
        firstPassMicrobialSampleCount: 2,
        firstPassMicrobialPassCount: 2,
        firstPassMicrobialPassRateBps: 10_000,
        latestMicrobialPassRateBps: 10_000,
        avgThcPctBps: 2550,
        avgTerpenePctBps: 290,
        avgMoisturePctBps: 1125,
        moistureDeltaFromTargetBps: -25,
        isMoistureWithinTargetBand: true,
      },
      {
        roomCode: 'ROOM_C',
        displayName: 'Room C',
        isCanonicalRoom: true,
        fixtureCount: 24,
        canopySqFt: 480,
        plannedCyclesBeforeCutoff: 4,
        eligibleCycleCount: 2,
        postCutoffCycleCount: 0,
        inProgressCycleCount: 1,
        eligibleDryFlowerTenthGrams: '900000',
        eligibleDryFlowerKg: '90.0000',
        eligibleTrimBiomassTenthGrams: '50000',
        eligibleTrimBiomassKg: '5.0000',
        postCutoffDryFlowerTenthGrams: '0',
        postCutoffDryFlowerKg: '0.0000',
        avgDryKgPerCycle: '45.0000',
        avgGramsPerLightTenths: '18750',
        avgGramsPerSqFtTenths: '938',
        firstPassMicrobialSampleCount: 2,
        firstPassMicrobialPassCount: 2,
        firstPassMicrobialPassRateBps: 10_000,
        latestMicrobialPassRateBps: 10_000,
        avgThcPctBps: 2500,
        avgTerpenePctBps: 280,
        avgMoisturePctBps: 1160,
        moistureDeltaFromTargetBps: 10,
        isMoistureWithinTargetBand: true,
      },
    ],
    unattributedRooms: [],
    portfolioTotals: {
      eligibleCycleCount: 6,
      postCutoffCycleCount: 1,
      eligibleDryFlowerTenthGrams: '3500000',
      eligibleDryFlowerKg: '350.0000',
      eligibleTrimBiomassTenthGrams: '150000',
      eligibleTrimBiomassKg: '15.0000',
      postCutoffDryFlowerTenthGrams: '400000',
      postCutoffDryFlowerKg: '40.0000',
      avgGramsPerLightTenths: '17500',
      avgGramsPerSqFtTenths: '875',
      firstPassMicrobialPassRateBps: 10_000,
      latestMicrobialPassRateBps: 10_000,
      avgThcPctBps: 2577,
      avgTerpenePctBps: 295,
      avgMoisturePctBps: 1144,
      moistureDeltaFromTargetBps: -6,
    },
    costLedger: {
      isGstHstRegistered: false,
      eligibleOpexCadMinor: 35_000_000,
      eligibleCapexCadMinor: 12_000_000,
      eligibleAllInCostCadMinor: 47_000_000,
      verifiedItcReceivableCadMinor: 0,
      netOfItcOpexCadMinor: 35_000_000,
      netOfItcAllInCostCadMinor: 47_000_000,
      deferredAccrualOpexCadMinor: 0,
      directLotLinkedOpexCadMinor: 5_000_000,
      sharedFacilityOpexCadMinor: 30_000_000,
      operatingOpexPerGramCadMinor: 100,
      retrofitCapexPerGramCadMinor: 34,
      allInCostPerGramCadMinor: 134,
      netOfItcOperatingOpexPerGramCadMinor: 100,
      netOfItcAllInCostPerGramCadMinor: 134,
      crossCutoffReversalCount: 1,
      excludedNonOperatingExpenses: { entryCount: 0, totalCadMinor: 0 },
      postCutoffExpenses: { entryCount: 0, opexCadMinor: 0, capexCadMinor: 0 },
      categoryBreakdown: [
        {
          category: ExpenseCategory.NUTRIENTS_AND_GROW_MEDIA,
          costClassification: 'OPEX',
          entryCount: 3,
          netAmountCadMinor: 35_000_000,
          verifiedItcCadMinor: 0,
        },
        {
          category: ExpenseCategory.FACILITY_RETROFIT_CAPEX,
          costClassification: 'CAPEX',
          entryCount: 1,
          netAmountCadMinor: 12_000_000,
          verifiedItcCadMinor: 0,
        },
      ],
    },
    actualB2bRevenue: {
      revenueRecognitionBasis: 'NET_PRE_TAX_EXCLUDING_HST',
      orderCount: 0,
      preCutoffOrderCount: 0,
      postCutoffOrderCount: 0,
      billedPreTaxCadMinor: 0,
      settledPreTaxCadMinor: 0,
      outstandingPreTaxCadMinor: 0,
      billedTaxExcludedCadMinor: 0,
      preCutoffBilledPreTaxCadMinor: 0,
      preCutoffSettledPreTaxCadMinor: 0,
      postCutoffBilledPreTaxCadMinor: 0,
      postCutoffSettledPreTaxCadMinor: 0,
      flowerBilledPreTaxCadMinor: 0,
      cloneBilledPreTaxCadMinor: 0,
    },
    buyoutUnderwriting: {
      revenueBasis: 'POLICY_WHOLESALE_BENCHMARK',
      assumedWholesalePricePerGramCadMinor: 350,
      buyoutPriceCadMinor: 60_000_000,
      buyoutCreditShareBps: 10_000,
      cumulativeEligibleDryFlowerTenthGrams: '3500000',
      cumulativeEligibleDryFlowerKg: '350.0000',
      impliedEligibleWholesaleRevenueCadMinor: 122_500_000,
      realizedEligibleOperatingEbitdaCadMinor: 87_500_000,
      netCashFlowAfterCapexCadMinor: 75_500_000,
      buyoutCreditAccumulatedCadMinor: 87_500_000,
      remainingBuyoutBalanceCadMinor: 0,
      buyoutCoverageBps: 10_000,
      projectedRemainingPreCutoffDryFlowerTenthGrams: '3500000',
      projectedRemainingPreCutoffDryFlowerKg: '350.0000',
      projectedTotalPreCutoffOperatingEbitdaCadMinor: 210_000_000,
      actualBilledPreTaxRevenueCadMinor: 0,
      actualSettledPreTaxRevenueCadMinor: 0,
      actualOutstandingPreTaxArCadMinor: 0,
      actualSettledOperatingEbitdaCadMinor: -35_000_000,
      gate2Recommendation: 'GO',
      gate2Criteria: [
        {
          criterionCode: 'CUMULATIVE_DRY_KG',
          label: 'Cumulative Eligible Dry Flower (kg)',
          evaluated: true,
          passed: true,
          actualDisplay: '350.0000 kg',
          targetDisplay: '>= 300.0 kg',
        },
      ],
    },
    eligibleCycles: [
      {
        cycleId: 'c1',
        sourceKind: 'DRYING_CURING_RUN',
        referenceCode: 'RUN-2027-0124',
        roomCode: 'ROOM_124',
        strainNames: ['Brockville Kush'],
        chopAt: '2027-05-01T10:00:00.000Z',
        completedAt: '2027-05-12T10:00:00.000Z',
        cutoffBucket: 'PRE_CUTOFF_ELIGIBLE',
        dryFlowerTenthGrams: '700000',
        dryFlowerKg: '70.0000',
        trimBiomassTenthGrams: '0',
        trimBiomassKg: '0.0000',
        gramsPerLightTenths: '17500',
        gramsPerSqFtTenths: '875',
        outputLotIds: ['lot-rel-1'],
      },
    ],
    postCutoffCycles: [
      {
        cycleId: 'c2',
        sourceKind: 'DRYING_CURING_RUN',
        referenceCode: 'RUN-2027-POST',
        roomCode: 'ROOM_124',
        strainNames: ['Brockville Kush'],
        chopAt: '2027-11-10T10:00:00.000Z',
        completedAt: '2027-11-22T10:00:00.000Z',
        cutoffBucket: 'POST_CUTOFF_PROJECTION',
        dryFlowerTenthGrams: '400000',
        dryFlowerKg: '40.0000',
        trimBiomassTenthGrams: '0',
        trimBiomassKg: '0.0000',
        gramsPerLightTenths: '10000',
        gramsPerSqFtTenths: '500',
        outputLotIds: ['lot-held-2'],
      },
    ],
    inProgressPipeline: [],
    wholesaleLots: [
      {
        lotId: 'lot-rel-1',
        lotBarcode: 'LOT-2027-0001',
        strainName: 'Brockville Kush',
        strainLineage: 'OG Kush x NL',
        roomCode: 'ROOM_124',
        lotStage: CannabisLotStage.DRIED_FLOWER,
        availableNetMassTenthGrams: '700000',
        availableNetMassKg: '70.0000',
        complianceHold: false,
        pathogenStatus: CannabisPathogenStatus.CLEAN,
        qapReleasedAt: '2027-06-15T12:00:00.000Z',
        latestCoa: {
          coaCertificateNumber: 'CERT-101',
          labName: 'Anandia Labs',
          thcPctBps: 2650,
          terpenePctBps: 310,
          moisturePctBps: 1150,
          microbialPass: true,
          heavyMetalsPass: true,
          pesticidesPass: true,
          testedAt: '2027-06-10T10:00:00.000Z',
        },
        macroPhotoCount: 2,
        hasInvalidMacroPhotoUrl: false,
        releaseStatus: 'RELEASED',
        blockingReasons: [],
      },
      {
        lotId: 'lot-held-2',
        lotBarcode: 'LOT-2027-0002',
        strainName: 'Brockville Kush',
        strainLineage: 'OG Kush x NL',
        roomCode: 'ROOM_115',
        lotStage: CannabisLotStage.DRIED_FLOWER,
        availableNetMassTenthGrams: '400000',
        availableNetMassKg: '40.0000',
        complianceHold: true,
        pathogenStatus: CannabisPathogenStatus.CLEAN,
        qapReleasedAt: null,
        latestCoa: null,
        macroPhotoCount: 0,
        hasInvalidMacroPhotoUrl: false,
        releaseStatus: 'DRAFT_NOT_RELEASED',
        blockingReasons: [
          'LOT_COMPLIANCE_HOLD_ACTIVE',
          'LAB_COA_MISSING',
          'QAP_RELEASE_PENDING',
        ],
      },
    ],
    ...overrides,
  };
}

describe('Issue #26 — Gloved-Friendly /cannabis/scoreboard UI', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('renders 3 room cards, buyout underwriting, OpEx vs CapEx $/g, cutoff timeline, and 1-click PDF buttons (>= 56px)', () => {
    const snap = buildSnapshot();
    render(
      <ScoreboardClient
        organizationId={ORG_CANNABIS}
        organizationName="Brockville Cannabis Processing"
        actorUserId={QAP_USER}
        actorRole={UserRole.CANNABIS_QAP_COMPLIANCE}
        isSummaryOnly={false}
        initialSnapshot={snap}
      />,
    );

    expect(screen.getByTestId('gate2-recommendation-badge').textContent).toBe(
      'GATE-2: GO',
    );
    expect(screen.getByTestId('room-card-ROOM_124')).toBeDefined();
    expect(screen.getByTestId('room-card-ROOM_115')).toBeDefined();
    expect(screen.getByTestId('room-card-ROOM_C')).toBeDefined();
    expect(screen.getByTestId('kpi-opex-per-gram').textContent).toBe('$1.00/g');
    expect(screen.getByTestId('kpi-capex-per-gram').textContent).toBe('$0.34/g');
    expect(screen.getByTestId('kpi-allin-per-gram').textContent).toBe('$1.34/g');
    expect(screen.getByTestId('cycle-row-RUN-2027-0124')).toBeDefined();
    expect(screen.getByTestId('cycle-row-RUN-2027-POST')).toBeDefined();

    // Released lot gets enabled Download PDF link (>= 56px touch target)
    const pdfLink = screen.getByTestId('download-spec-sheet-LOT-2027-0001');
    expect(pdfLink.getAttribute('href')).toBe(
      '/api/cannabis/lots/lot-rel-1/spec-sheet',
    );
    expect((pdfLink as HTMLElement).style.minHeight).toBe('56px');
    expect((pdfLink as HTMLElement).style.minWidth).toBe('56px');

    // Held lot blocks spec sheet and exposes draft preview for FULL role
    const blockedBtn = screen.getByTestId(
      'blocked-spec-sheet-LOT-2027-0002',
    ) as HTMLButtonElement;
    expect(blockedBtn.disabled).toBe(true);
    expect(
      screen.getByTestId('draft-spec-sheet-LOT-2027-0002').getAttribute('href'),
    ).toBe('/api/cannabis/lots/lot-held-2/spec-sheet?draft=true');
  });

  it('refetches on cutoffDate submit and discards stale out-of-order responses', async () => {
    const baseSnapshot = buildSnapshot();
    const snap1 = buildSnapshot({
      takeoverCutoffDate: '2027-10-31',
      buyoutUnderwriting: {
        ...baseSnapshot.buyoutUnderwriting,
        cumulativeEligibleDryFlowerKg: '300.0000',
      },
    });
    const snap2 = buildSnapshot({
      takeoverCutoffDate: '2027-08-01',
      buyoutUnderwriting: {
        ...baseSnapshot.buyoutUnderwriting,
        cumulativeEligibleDryFlowerKg: '185.0000',
      },
    });

    let resolveFirst!: (res: Response) => void;
    let firstSignal: AbortSignal | null | undefined;
    let callCount = 0;
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        callCount += 1;
        if (callCount === 1) {
          firstSignal = init?.signal;
          return new Promise<Response>((resolve) => {
            resolveFirst = resolve;
          });
        }
        return new Response(JSON.stringify(snap2), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    );

    render(
      <ScoreboardClient
        organizationId={ORG_CANNABIS}
        organizationName="Brockville Cannabis Processing"
        actorUserId={QAP_USER}
        actorRole={UserRole.CANNABIS_QAP_COMPLIANCE}
        isSummaryOnly={false}
        initialSnapshot={snap1}
        fetchFn={fetchMock as unknown as typeof fetch}
      />,
    );

    expect(screen.getByTestId('kpi-cumulative-dry-kg').textContent).toBe(
      '300.0000 kg',
    );

    const input = screen.getByTestId('input-cutoff-date') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '2027-09-01' } });
    fireEvent.click(screen.getByTestId('btn-apply-cutoff'));

    // Submit a second cutoff query while the first request is still in-flight
    fireEvent.change(input, { target: { value: '2027-08-01' } });
    fireEvent.click(screen.getByTestId('btn-apply-cutoff'));

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(firstSignal?.aborted).toBe(true);

    await waitFor(() => {
      expect(screen.getByTestId('kpi-cumulative-dry-kg').textContent).toBe(
        '185.0000 kg',
      );
      expect(input.value).toBe('2027-08-01');
    });

    // Resolve stale first response late and wait for its .json() promise to
    // fully settle inside act() — must NOT overwrite snap2!
    let resolveJsonSettled!: () => void;
    const firstJsonSettledPromise = new Promise<void>((resolve) => {
      resolveJsonSettled = resolve;
    });
    let firstJsonSettled = false;
    const staleResponse = new Response(JSON.stringify(snap1), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
    const originalJson = staleResponse.json.bind(staleResponse);
    staleResponse.json = async () => {
      try {
        return await originalJson();
      } finally {
        firstJsonSettled = true;
        resolveJsonSettled();
      }
    };

    await act(async () => {
      resolveFirst(staleResponse);
      await firstJsonSettledPromise;
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(firstJsonSettled).toBe(true);
    expect(screen.getByTestId('kpi-cumulative-dry-kg').textContent).toBe(
      '185.0000 kg',
    );
    expect(input.value).toBe('2027-08-01');
  });

  it('renders unauthorized screen for salvage orgs or unpermitted roles via Server Component', async () => {
    resolveAuthMock.mockResolvedValueOnce(
      createAuthSessionContext({
        userId: TECH_USER,
        activeOrganizationId: ORG_CANNABIS,
        role: UserRole.NURSERY_CULTIVATION_TECH,
        activeOrganizationType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
        activeMemberships: [
          {
            membershipId: 'm1',
            organizationId: ORG_CANNABIS,
            organizationSlug: 'ORG_CANNABIS_NURSERY_PROC',
            organizationName: 'Brockville Cannabis',
            organizationType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
            role: UserRole.NURSERY_CULTIVATION_TECH,
            isDefaultWorkspace: true,
          },
        ],
        aal: 'aal1',
        mfaEnrolled: false,
      }),
    );

    const deniedTree = await CannabisScoreboardPage();
    render(deniedTree);
    expect(screen.getByTestId('cannabis-scoreboard-unauthorized')).toBeDefined();

    cleanup();
    resolveAuthMock.mockRejectedValueOnce(
      new AuthError('UNAUTHENTICATED', 'Authentication required.'),
    );
    const unauthTree = await CannabisScoreboardPage();
    render(unauthTree);
    expect(
      screen.getByTestId('cannabis-scoreboard-unauthorized').textContent,
    ).toContain('Authentication required.');

    cleanup();
    resolveAuthMock.mockResolvedValueOnce(
      createAuthSessionContext({
        userId: QAP_USER,
        activeOrganizationId: ORG_SALVAGE,
        role: UserRole.ARCHITECT_CFO,
        activeOrganizationType: OrganizationType.SALVAGE_AND_EXPORT,
        activeMemberships: [
          {
            membershipId: 'm2',
            organizationId: ORG_SALVAGE,
            organizationSlug: 'ORG_SALVAGE_EXPORT',
            organizationName: 'Ontario Salvage',
            organizationType: OrganizationType.SALVAGE_AND_EXPORT,
            role: UserRole.ARCHITECT_CFO,
            isDefaultWorkspace: true,
          },
        ],
        aal: 'aal2',
        mfaEnrolled: true,
      }),
    );
    const salvageDenied = await CannabisScoreboardPage();
    render(salvageDenied);
    expect(
      screen.getByTestId('cannabis-scoreboard-unauthorized'),
    ).toBeDefined();
  });
});
