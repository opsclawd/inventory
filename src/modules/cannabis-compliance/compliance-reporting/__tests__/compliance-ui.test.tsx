// @vitest-environment jsdom
import React from 'react';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import {
  CannabisLotStage,
  CannabisPathogenStatus,
  CannabisTrackingUnit,
  OrganizationType,
  UserRole,
} from '@prisma/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import CannabisCompliancePage from '@/app/(cannabis)/cannabis/compliance/page';
import { ComplianceClient } from '@/app/(cannabis)/cannabis/compliance/compliance-client';
import { CTLS_REPORTING_CLASSES } from '@/core/domain/cannabis';
import { AuthError } from '@/modules/shared-ops/auth';
import { createAuthSessionContext } from '@/modules/shared-ops/auth/auth.contracts';
import { PHASE1A_SEED_IDS } from '../../../../../prisma/seed';
import type {
  ComplianceLotsOverviewResult,
  MonthlyCompliancePreviewResult,
} from '../compliance-reporting.contracts';

const resolveAuthMock = vi.hoisted(() => vi.fn());

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    refresh: vi.fn(),
    replace: vi.fn(),
    push: vi.fn(),
  }),
  redirect: vi.fn(),
}));

vi.mock('@/modules/shared-ops/auth', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/modules/shared-ops/auth')>();
  return {
    ...actual,
    resolveAuthSessionContext: resolveAuthMock,
  };
});

const ORG_CANNABIS = PHASE1A_SEED_IDS.orgs.ORG_CANNABIS_NURSERY_PROC;
const QAP_USER = PHASE1A_SEED_IDS.users.cannabisQap;
const HUNTER_USER = PHASE1A_SEED_IDS.users.hunterMechanic;

function buildCtlsPreview(
  overrides?: Partial<MonthlyCompliancePreviewResult>,
): MonthlyCompliancePreviewResult {
  const zeroBalances = Object.fromEntries(
    CTLS_REPORTING_CLASSES.map((c) => [
      c,
      { massTenthGrams: '0', discreteUnits: 0 },
    ]),
  ) as MonthlyCompliancePreviewResult['bookLedgerOpeningByClass'];

  return {
    accessMode: 'FULL',
    organizationId: ORG_CANNABIS,
    organizationName: 'Brockville Cannabis Processing',
    healthCanadaLicenseNumber: 'LIC-BROCK-01',
    craBusinessNumberBn15: '123456789RC0001',
    reportingPeriod: '2026-10',
    previousReportingPeriod: '2026-09',
    priorPeriodGapDetected: false,
    latestPriorCtlsPeriod: null,
    latestPriorB300Period: null,
    priorLedgerIntegrity: { verified: true, discrepancies: [] },
    bookLedgerOpeningByClass: zeroBalances,
    ctlsOpeningByClass: zeroBalances,
    priorCtlsFilingReceipt: null,
    currentCtlsFilingReceipt: null,
    priorB300FilingReceipt: null,
    currentB300FilingReceipt: null,
    ctls: {
      reportingPeriod: '2026-10',
      toleranceBps: 500,
      rows: CTLS_REPORTING_CLASSES.map((cls) => ({
        ctlsClass: cls,
        authoritativeUnit:
          cls === 'SEEDS' ||
          cls === 'VEGETATIVE_PLANTS' ||
          cls === 'WHOLE_CANNABIS_PLANTS' ||
          cls === 'PACKAGED_DRIED_AND_FRESH' ||
          cls === 'PACKAGED_EXTRACTS_AND_OTHER'
            ? 'DISCRETE_UNITS'
            : 'TENTH_GRAMS',
        tracksCompanionMass:
          cls === 'PACKAGED_DRIED_AND_FRESH' ||
          cls === 'PACKAGED_EXTRACTS_AND_OTHER',
        openingMassTenthGrams: cls === 'DRIED_CANNABIS' ? '10000' : '0',
        openingDiscreteUnits: 0,
        additionsMassTenthGrams: '0',
        additionsDiscreteUnits: 0,
        reductionsMassTenthGrams: '0',
        reductionsDiscreteUnits: 0,
        expectedClosingMassTenthGrams: cls === 'DRIED_CANNABIS' ? '10000' : '0',
        expectedClosingDiscreteUnits: 0,
        expectedClosingKg: cls === 'DRIED_CANNABIS' ? '1.0000' : '0.0000',
        reportedClosingMassTenthGrams: null,
        reportedClosingDiscreteUnits: null,
        reportedClosingKg: null,
        varianceMassTenthGrams: null,
        varianceDiscreteUnits: null,
        varianceBps: null,
        companionMassVarianceBps: null,
        closingVerificationStatus: 'UNVERIFIED_BOOK_PROJECTION',
        continuityVerified: false,
      })),
      excludedCultivationWasteEventCount: 2,
      excludedCultivationWasteEventIds: ['ev-1', 'ev-2'],
      unverifiedClasses: [...CTLS_REPORTING_CLASSES],
      violatingClasses: [],
      continuityCompliant: false,
      blockingCodes: ['CTLS_OBSERVED_CLOSING_REQUIRED'],
    },
    b300: {
      reportingPeriod: '2026-10',
      schedules: {
        floweringMaterial: {
          schedule: 'FLOWERING_MATERIAL',
          opening: '10000',
          additions: '0',
          dutiableRemovals: '200',
          nonDutiableReductions: '0',
          totalReductions: '200',
          expectedClosing: '9800',
          reportedClosing: null,
          priorPeriodClosingDrift: null,
          closingDrift: null,
          dutyRateCadMinorPerUnit: '10',
          federalExciseDutyCadMinor: '2000',
          verificationStatus: 'UNVERIFIED_BOOK_PROJECTION',
          zeroDriftVerified: false,
        },
        nonFloweringMaterial: {
          schedule: 'NON_FLOWERING_MATERIAL',
          opening: '0',
          additions: '0',
          dutiableRemovals: '0',
          nonDutiableReductions: '0',
          totalReductions: '0',
          expectedClosing: '0',
          reportedClosing: null,
          priorPeriodClosingDrift: null,
          closingDrift: null,
          dutyRateCadMinorPerUnit: '3',
          federalExciseDutyCadMinor: '0',
          verificationStatus: 'UNVERIFIED_BOOK_PROJECTION',
          zeroDriftVerified: false,
        },
        vegetativePlants: {
          schedule: 'VEGETATIVE_PLANTS',
          opening: '4',
          additions: '0',
          dutiableRemovals: '0',
          nonDutiableReductions: '0',
          totalReductions: '0',
          expectedClosing: '4',
          reportedClosing: null,
          priorPeriodClosingDrift: null,
          closingDrift: null,
          dutyRateCadMinorPerUnit: '0',
          federalExciseDutyCadMinor: '0',
          verificationStatus: 'UNVERIFIED_BOOK_PROJECTION',
          zeroDriftVerified: false,
        },
        extractTotalThc: {
          schedule: 'EXTRACT_TOTAL_THC',
          opening: '0',
          additions: '0',
          dutiableRemovals: '0',
          nonDutiableReductions: '0',
          totalReductions: '0',
          expectedClosing: '0',
          reportedClosing: null,
          priorPeriodClosingDrift: null,
          closingDrift: null,
          dutyRateCadMinorPerUnit: '1',
          federalExciseDutyCadMinor: '0',
          verificationStatus: 'UNVERIFIED_BOOK_PROJECTION',
          zeroDriftVerified: false,
        },
      },
      dutyBreakdownCadMinor: {
        floweringDutyCadMinor: '2000',
        nonFloweringDutyCadMinor: '0',
        extractThcDutyCadMinor: '0',
        totalFederalExciseDutyCadMinor: '2000',
      },
      excludedCultivationWasteEventCount: 2,
      driftSchedules: [],
      unverifiedSchedules: [
        'FLOWERING_MATERIAL',
        'NON_FLOWERING_MATERIAL',
        'VEGETATIVE_PLANTS',
        'EXTRACT_TOTAL_THC',
      ],
      zeroDriftVerified: false,
      blockingCodes: ['B300_OBSERVED_CLOSING_REQUIRED'],
    },
    liveLotBalances: {
      ctlsByClass: zeroBalances!,
      b300: {
        floweringMassTenthGrams: '9800',
        nonFloweringMassTenthGrams: '0',
        vegetativePlants: 4,
        extractTotalThcMg: '0',
      },
    },
    ...overrides,
  };
}

function buildLotsOverview(): ComplianceLotsOverviewResult {
  const pkgId = '96000000-0000-4000-8000-000000000011';
  const motherId = '96000000-0000-4000-8000-000000000012';
  const releasedId = '96000000-0000-4000-8000-000000000013';

  return {
    organizationId: ORG_CANNABIS,
    organizationName: 'Brockville Cannabis Processing',
    extractNonDiscreteContainerMaxThcMg: '1000',
    lots: [
      {
        id: pkgId,
        organizationId: ORG_CANNABIS,
        lotBarcode: 'LOT-PKG-UNDECLARED',
        strainName: 'Pink Kush',
        lotStage: CannabisLotStage.PACKAGED_RETAIL_UNIT,
        pathogenStatus: CannabisPathogenStatus.CLEAN,
        trackingUnit: CannabisTrackingUnit.DISCRETE_UNITS,
        discreteUnits: 10,
        netMassTenthGrams: '350',
        netMassKg: '0.0350',
        flowerMassTenthGrams: '350',
        nonFlowerMassTenthGrams: '0',
        totalThcMg: null,
        roomCode: 'ROOM_115',
        establishedCtlsCategory: 'PACKAGED_DRIED_AND_FRESH',
        isCtlsCategoryEventEstablished: true,
        complianceHold: false,
        labCoaStorageKey: null,
        nncpNoticeId: null,
        nncpSubmittedAt: null,
        pcpDocumentStorageKey: null,
        pcpSha256Hash: null,
        releaseProductClass: null,
        qapReleasedAt: null,
        qapReleasedByUserId: null,
        version: 1,
        latestCoa: null,
        coaHistory: [],
        releaseChecklist: {
          allowed: false,
          productClass: null,
          productClassRequired: true,
          nncpExemptUnderS244: false,
          nncpRequired: false,
          nncpElapsedDays: null,
          nncpWaitSatisfied: false,
          pcpRequired: false,
          pcpSatisfied: false,
          extractNonDiscreteThcCapApplies: false,
          maxContainerThcMg: '1000',
          containerTotalThcMg: null,
          containerThcPreviewBasis: 'LOT_TOTAL_EXACT',
          coaAssessment: {
            required: true,
            hasStorageKey: false,
            failedPanels: [],
            missingPanels: ['microbialPass', 'heavyMetalsPass', 'pesticidesPass'],
            passed: false,
            provenance: 'MISSING',
          },
          blockingCodes: ['PRODUCT_CLASS_REQUIRED', 'LAB_COA_REQUIRED'],
          warnings: [],
        },
      },
      {
        id: motherId,
        organizationId: ORG_CANNABIS,
        lotBarcode: 'LOT-MOTHER-HLVD',
        strainName: 'Gelato',
        lotStage: CannabisLotStage.MOTHER_PLANT,
        pathogenStatus: CannabisPathogenStatus.QUARANTINED_POSITIVE,
        trackingUnit: CannabisTrackingUnit.PLANTS,
        discreteUnits: 1,
        netMassTenthGrams: '0',
        netMassKg: '0.0000',
        flowerMassTenthGrams: '0',
        nonFlowerMassTenthGrams: '0',
        totalThcMg: null,
        roomCode: 'MOTHER',
        establishedCtlsCategory: 'VEGETATIVE_PLANTS',
        isCtlsCategoryEventEstablished: true,
        complianceHold: true,
        labCoaStorageKey: null,
        nncpNoticeId: null,
        nncpSubmittedAt: null,
        pcpDocumentStorageKey: null,
        pcpSha256Hash: null,
        releaseProductClass: null,
        qapReleasedAt: null,
        qapReleasedByUserId: null,
        version: 1,
        latestCoa: null,
        coaHistory: [],
        releaseChecklist: {
          allowed: false,
          productClass: 'VEGETATIVE_PLANTS_OR_SEEDS',
          productClassRequired: false,
          nncpExemptUnderS244: true,
          nncpRequired: false,
          nncpElapsedDays: null,
          nncpWaitSatisfied: true,
          pcpRequired: false,
          pcpSatisfied: true,
          extractNonDiscreteThcCapApplies: false,
          maxContainerThcMg: '1000',
          containerTotalThcMg: null,
          containerThcPreviewBasis: 'LOT_TOTAL_EXACT',
          coaAssessment: {
            required: false,
            hasStorageKey: false,
            failedPanels: [],
            missingPanels: ['microbialPass', 'heavyMetalsPass', 'pesticidesPass'],
            passed: true,
            provenance: 'MISSING',
          },
          blockingCodes: [
            'MOTHER_PATHOGEN_QUARANTINED',
            'LOT_COMPLIANCE_HOLD_ACTIVE',
          ],
          warnings: [],
        },
      },
      {
        id: releasedId,
        organizationId: ORG_CANNABIS,
        lotBarcode: 'LOT-RELEASED-EXT',
        strainName: 'Live Rosin',
        lotStage: CannabisLotStage.LIVE_ROSIN_EXTRACT,
        pathogenStatus: CannabisPathogenStatus.CLEAN,
        trackingUnit: CannabisTrackingUnit.TENTH_GRAMS,
        discreteUnits: 0,
        netMassTenthGrams: '100',
        netMassKg: '0.0100',
        flowerMassTenthGrams: '0',
        nonFlowerMassTenthGrams: '0',
        totalThcMg: '850',
        roomCode: 'EXTR',
        establishedCtlsCategory: 'EXTRACTS_INHALED',
        isCtlsCategoryEventEstablished: true,
        complianceHold: false,
        labCoaStorageKey: `${ORG_CANNABIS}/evidence/11111111-1111-4111-8111-111111111111`,
        nncpNoticeId: 'NNCP-2026-001',
        nncpSubmittedAt: '2026-08-01T00:00:00.000Z',
        pcpDocumentStorageKey: `${ORG_CANNABIS}/evidence/22222222-2222-4222-8222-222222222222`,
        pcpSha256Hash: 'abc123',
        releaseProductClass: 'CANNABIS_EXTRACT',
        qapReleasedAt: '2026-10-16T12:00:00.000Z',
        qapReleasedByUserId: QAP_USER,
        version: 4,
        latestCoa: {
          id: '88000000-0000-4000-8000-000000000001',
          organizationId: ORG_CANNABIS,
          cannabisLotId: releasedId,
          coaStorageKey: `${ORG_CANNABIS}/evidence/11111111-1111-4111-8111-111111111111`,
          coaSha256Hash: 'def456',
          coaCertificateNumber: 'COA-2026-REL1',
          labName: 'High North Labs',
          thcPctBps: 7800,
          terpenePctBps: 450,
          moisturePctBps: 100,
          microbialPass: true,
          heavyMetalsPass: true,
          pesticidesPass: true,
          testedAt: '2026-10-15T12:00:00.000Z',
          recordedByUserId: QAP_USER,
          createdAt: '2026-10-15T12:05:00.000Z',
        },
        coaHistory: [
          {
            id: '88000000-0000-4000-8000-000000000001',
            organizationId: ORG_CANNABIS,
            cannabisLotId: releasedId,
            coaStorageKey: `${ORG_CANNABIS}/evidence/11111111-1111-4111-8111-111111111111`,
            coaSha256Hash: 'def456',
            coaCertificateNumber: 'COA-2026-REL1',
            labName: 'High North Labs',
            thcPctBps: 7800,
            terpenePctBps: 450,
            moisturePctBps: 100,
            microbialPass: true,
            heavyMetalsPass: true,
            pesticidesPass: true,
            testedAt: '2026-10-15T12:00:00.000Z',
            recordedByUserId: QAP_USER,
            createdAt: '2026-10-15T12:05:00.000Z',
          },
        ],
        releaseChecklist: {
          allowed: true,
          productClass: 'CANNABIS_EXTRACT',
          productClassRequired: false,
          nncpExemptUnderS244: false,
          nncpRequired: true,
          nncpElapsedDays: 76,
          nncpWaitSatisfied: true,
          pcpRequired: true,
          pcpSatisfied: true,
          extractNonDiscreteThcCapApplies: true,
          maxContainerThcMg: '1000',
          containerTotalThcMg: '850',
          containerThcPreviewBasis: 'LOT_TOTAL_EXACT',
          coaAssessment: {
            required: true,
            hasStorageKey: true,
            failedPanels: [],
            missingPanels: [],
            passed: true,
            provenance: 'STRUCTURED_PANELS',
          },
          blockingCodes: [],
          warnings: [],
        },
      },
    ],
  };
}

describe('Issue #25 (FR-CAN-04) — Gloved-Friendly /cannabis/compliance UI', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    resolveAuthMock.mockReset();
  });

  it('renders 14-class CTLS, B300, PRODUCT_CLASS_REQUIRED (without VEGETATIVE_PLANTS_OR_SEEDS), QUARANTINED_POSITIVE, and post-release locks with >=56px targets', async () => {
    const preview = buildCtlsPreview();
    const overview = buildLotsOverview();
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/api/cannabis/compliance/ctls') && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            error: {
              code: 'CTLS_CONTINUITY_TOLERANCE_EXCEEDED',
              message: 'Variance exceeds ±5.0%.',
            },
          }),
          { status: 422, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (
        url.includes('view=presign') ||
        url.startsWith('/api/storage/presign-download')
      ) {
        return new Response(
          JSON.stringify({
            lotId: overview.lots[2]!.id,
            documentType: 'coa',
            coaRecordId: overview.lots[2]!.coaHistory[0]!.id,
            storageKey: overview.lots[2]!.labCoaStorageKey,
            presignedUrl: 'https://private-r2.storage.invalid/signed.pdf',
            expiresInSeconds: 900,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify(preview), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);

    render(
      <ComplianceClient
        organizationId={ORG_CANNABIS}
        organizationName="Brockville Cannabis Processing"
        actorUserId={QAP_USER}
        actorRole={UserRole.CANNABIS_QAP_COMPLIANCE}
        aal="aal2"
        isSummaryOnly={false}
        canExport={true}
        canSignOff={true}
        initialPreview={preview}
        initialLotsOverview={overview}
      />,
    );

    // Gloved-friendly >= 56px touch target verification
    const exportBtn = screen.getByTestId('export-ctls-csv-btn');
    expect(exportBtn.style.minHeight).toBe('56px');
    expect(screen.getByTestId('qap-release-lot-btn').style.minHeight).toBe(
      '56px',
    );
    expect(
      screen.getByTestId('cultivation-waste-exclusion-badge').textContent,
    ).toContain('2 event(s)');

    // Lot 1 (PACKAGED_RETAIL_UNIT with null releaseProductClass): displays PRODUCT_CLASS_REQUIRED without crashing
    expect(screen.getByTestId('product-class-required-badge')).toBeTruthy();
    const classSelect = screen.getByTestId('regulatory-product-class-select');
    const optionValues = Array.from(
      within(classSelect).getAllByRole('option'),
    ).map((opt) => (opt as HTMLOptionElement).value);
    expect(optionValues).toContain('DRIED_CANNABIS');
    expect(optionValues).toContain('FRESH_CANNABIS');
    expect(optionValues).not.toContain('VEGETATIVE_PLANTS_OR_SEEDS');

    // Trigger CTLS export -> surfaces 422 blocking message cleanly
    fireEvent.click(exportBtn);
    await waitFor(() => {
      expect(screen.getByTestId('compliance-feedback').textContent).toContain(
        'CTLS_CONTINUITY_TOLERANCE_EXCEEDED',
      );
    });

    // Switch to Lot 2 (QUARANTINED_POSITIVE mother plant)
    const lotSelect = screen.getByTestId('compliance-lot-select');
    fireEvent.change(lotSelect, { target: { value: overview.lots[1]!.id } });
    expect(screen.getByTestId('pathogen-quarantine-badge')).toBeTruthy();

    // Switch to Lot 3 (released extract) -> displays post-release lock and presigned view button
    fireEvent.change(lotSelect, { target: { value: overview.lots[2]!.id } });
    expect(screen.getByTestId('post-release-lock-notice')).toBeTruthy();
    expect(
      (
        screen.getByTestId(
          'save-regulatory-metadata-btn',
        ) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect(
      (screen.getByTestId('qap-release-lot-btn') as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    const viewCoaBtn = screen.getByTestId(
      `presign-coa-${overview.lots[2]!.coaHistory[0]!.id}`,
    );
    fireEvent.click(viewCoaBtn);
    await waitFor(() => {
      expect(openSpy).toHaveBeenCalledWith(
        'https://private-r2.storage.invalid/signed.pdf',
        '_blank',
        'noopener,noreferrer',
      );
    });
  });

  it('renders SUMMARY_ONLY redaction for HUNTER_MECHANIC and access denied screen when unauthorized', async () => {
    const summaryPreview = buildCtlsPreview({
      accessMode: 'SUMMARY_ONLY',
      healthCanadaLicenseNumber: null,
      craBusinessNumberBn15: null,
      bookLedgerOpeningByClass: null,
      ctlsOpeningByClass: null,
      liveLotBalances: null,
    });

    render(
      <ComplianceClient
        organizationId={ORG_CANNABIS}
        organizationName="Brockville Cannabis Processing"
        actorUserId={HUNTER_USER}
        actorRole={UserRole.HUNTER_MECHANIC}
        aal="aal2"
        isSummaryOnly={true}
        canExport={false}
        canSignOff={false}
        initialPreview={summaryPreview}
      />,
    );

    expect(screen.getByTestId('summary-only-coa-redacted')).toBeTruthy();
    expect(screen.queryByTestId('export-ctls-csv-btn')).toBeNull();
    expect(screen.queryByTestId('compliance-lot-select')).toBeNull();

    // Server component page.tsx renders access denied screen when AuthError is thrown
    resolveAuthMock.mockRejectedValueOnce(
      new AuthError('CAPABILITY_FORBIDDEN', 'Role lacks FR-CAN-04 permission.'),
    );
    const deniedElement = await CannabisCompliancePage();
    cleanup();
    render(deniedElement);
    expect(
      screen.getByTestId('cannabis-compliance-unauthorized').textContent,
    ).toContain('Role lacks FR-CAN-04 permission.');

    // Server component page.tsx renders ComplianceClient when authorized
    resolveAuthMock.mockResolvedValueOnce(
      createAuthSessionContext({
        userId: QAP_USER,
        activeOrganizationId: ORG_CANNABIS,
        activeOrganizationType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
        role: UserRole.CANNABIS_QAP_COMPLIANCE,
        aal: 'aal2',
        mfaEnrolled: true,
        activeMemberships: [
          {
            membershipId: '30000000-0000-4000-8000-000000000008',
            organizationId: ORG_CANNABIS,
            organizationSlug: 'ORG_CANNABIS_NURSERY_PROC',
            organizationName: 'Brockville Cannabis Processing',
            organizationType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
            role: UserRole.CANNABIS_QAP_COMPLIANCE,
            isDefaultWorkspace: true,
          },
        ],
      }),
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (String(url).includes('/api/cannabis/compliance/coa')) {
          return new Response(JSON.stringify(buildLotsOverview()), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify(buildCtlsPreview()), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );
    const pageElement = await CannabisCompliancePage();
    cleanup();
    render(pageElement);
    expect(screen.getByTestId('cannabis-compliance-page')).toBeTruthy();
  });

  it('starts unfiled CTLS/B300/CoA forms blank without fabricating counts, preserves sub-day NNCP timestamp, offers 5 classes for zero-event PACKAGED_RETAIL_UNIT, and debounces/aborts period loads', async () => {
    const preview = buildCtlsPreview();
    const overview = buildLotsOverview();
    const zeroEventPkgId = '96000000-0000-4000-8000-000000000014';
    const extractPreserveId = '96000000-0000-4000-8000-000000000015';

    const extendedOverview: ComplianceLotsOverviewResult = {
      ...overview,
      lots: [
        ...overview.lots,
        {
          ...overview.lots[0]!,
          id: zeroEventPkgId,
          lotBarcode: 'LOT-PKG-ZERO-EVENTS',
          lotStage: CannabisLotStage.PACKAGED_RETAIL_UNIT,
          discreteUnits: 0,
          netMassTenthGrams: '0',
          netMassKg: '0.0000',
          flowerMassTenthGrams: '0',
          nonFlowerMassTenthGrams: '0',
          totalThcMg: null,
          establishedCtlsCategory: 'PACKAGED_DRIED_AND_FRESH',
          isCtlsCategoryEventEstablished: false,
        },
        {
          ...overview.lots[2]!,
          id: extractPreserveId,
          lotBarcode: 'LOT-EXT-NNCP-SUBDAY',
          qapReleasedAt: null,
          qapReleasedByUserId: null,
          nncpNoticeId: 'NNCP-SUBDAY-01',
          nncpSubmittedAt: '2026-08-01T18:30:45.123Z',
        },
      ],
    };

    const postBodies: Array<{ url: string; method: string; body: unknown }> = [];
    const getUrls: string[] = [];

    let resolveSlowSepPreview!: (res: Response) => void;

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (method === 'GET') {
        getUrls.push(url);
        if (url.includes('period=2026-09')) {
          return await new Promise<Response>((resolve) => {
            resolveSlowSepPreview = resolve;
          });
        }
        if (url.includes('period=2026-10')) {
          return new Response(
            JSON.stringify(buildCtlsPreview({ reportingPeriod: '2026-10' })),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/api/cannabis/compliance/coa')) {
          return new Response(JSON.stringify(extendedOverview), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify(preview), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      const parsedBody = init?.body ? JSON.parse(String(init.body)) : null;
      postBodies.push({ url, method, body: parsedBody });
      if (url.startsWith('/api/cannabis/compliance/ctls')) {
        return new Response(
          JSON.stringify({
            error: {
              code: 'CTLS_OBSERVED_CLOSING_REQUIRED',
              message: 'Observed closing required.',
            },
          }),
          { status: 422, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          replayed: false,
          lot: extendedOverview.lots[4],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    // Render WITH initialPreview & initialLotsOverview first to test blank defaults, non-integer validation, 5-class selector, and sub-day NNCP preservation
    render(
      <ComplianceClient
        organizationId={ORG_CANNABIS}
        organizationName="Brockville Cannabis Processing"
        actorUserId={QAP_USER}
        actorRole={UserRole.CANNABIS_QAP_COMPLIANCE}
        aal="aal2"
        isSummaryOnly={false}
        canExport={true}
        canSignOff={true}
        initialPreview={preview}
        initialLotsOverview={extendedOverview}
      />,
    );

    // 1. Unfiled CTLS & B300 inputs start blank (''), never pre-populated with expectedClosing
    expect(
      (screen.getByTestId('ctls-reported-mass-DRIED_CANNABIS') as HTMLInputElement)
        .value,
    ).toBe('');
    expect(
      (
        screen.getByTestId(
          'ctls-reported-units-DRIED_CANNABIS',
        ) as HTMLInputElement
      ).value,
    ).toBe('');
    expect(
      (
        screen.getByTestId(
          'b300-reported-floweringMassTenthGrams',
        ) as HTMLInputElement
      ).value,
    ).toBe('');

    // 2. Lab CoA inputs start empty and contaminant panel selects default to 'null'
    expect(
      (screen.getByTestId('coa-tested-at-input') as HTMLInputElement).value,
    ).toBe('');
    expect(
      (screen.getByTestId('coa-thc-bps-input') as HTMLInputElement).value,
    ).toBe('');
    expect(
      (screen.getByTestId('coa-microbial-select') as HTMLSelectElement).value,
    ).toBe('null');

    // 3. Exporting unfiled CTLS sends {} (not fabricated expectedClosing) and B300 sends null (not '0')
    fireEvent.click(screen.getByTestId('export-ctls-csv-btn'));
    await waitFor(() => {
      expect(postBodies.length).toBe(1);
    });
    expect(
      (postBodies[0]!.body as { reportedClosingByClass: unknown })
        .reportedClosingByClass,
    ).toEqual({});

    fireEvent.click(screen.getByTestId('export-b300-csv-btn'));
    await waitFor(() => {
      expect(postBodies.length).toBe(2);
    });
    expect(
      (postBodies[1]!.body as { reportedClosingBalances: unknown })
        .reportedClosingBalances,
    ).toBeNull();

    // Non-integer entry ('abc') is rejected client-side without sending or coercing to 0
    fireEvent.change(screen.getByTestId('b300-reported-floweringMassTenthGrams'), {
      target: { value: 'abc' },
    });
    fireEvent.click(screen.getByTestId('export-b300-csv-btn'));
    expect(screen.getByTestId('compliance-feedback').textContent).toContain(
      'non-negative whole integer',
    );
    expect(postBodies.length).toBe(2);

    // 4. Zero-event, zero-balance PACKAGED_RETAIL_UNIT offers all 5 finished/consumer classes (still excluding VEGETATIVE_PLANTS_OR_SEEDS)
    fireEvent.change(screen.getByTestId('compliance-lot-select'), {
      target: { value: zeroEventPkgId },
    });
    const zeroClassOptions = Array.from(
      within(
        screen.getByTestId('regulatory-product-class-select'),
      ).getAllByRole('option'),
    ).map((opt) => (opt as HTMLOptionElement).value);
    expect(zeroClassOptions).toContain('DRIED_CANNABIS');
    expect(zeroClassOptions).toContain('FRESH_CANNABIS');
    expect(zeroClassOptions).toContain('CANNABIS_EXTRACT');
    expect(zeroClassOptions).toContain('CANNABIS_TOPICAL');
    expect(zeroClassOptions).toContain('EDIBLE_CANNABIS');
    expect(zeroClassOptions).not.toContain('VEGETATIVE_PLANTS_OR_SEEDS');

    // 5. Preserves sub-day nncpSubmittedAt timestamp when saving unrelated metadata without changing date input
    fireEvent.change(screen.getByTestId('compliance-lot-select'), {
      target: { value: extractPreserveId },
    });
    fireEvent.change(screen.getByTestId('regulatory-nncp-id-input'), {
      target: { value: 'NNCP-SUBDAY-02' },
    });
    fireEvent.click(screen.getByTestId('save-regulatory-metadata-btn'));
    await waitFor(() => {
      expect(postBodies.length).toBe(3);
    });
    const patchBody = postBodies[2]!.body as Record<string, unknown>;
    expect(patchBody.nncpNoticeId).toBe('NNCP-SUBDAY-02');
    expect('nncpSubmittedAt' in patchBody).toBe(false);

    // 6. Without initialPreview/initialLotsOverview, editing period input does NOT trigger GETs until Load Period is clicked,
    //    and out-of-order stale period responses are discarded.
    cleanup();
    getUrls.length = 0;

    render(
      <ComplianceClient
        organizationId={ORG_CANNABIS}
        organizationName="Brockville Cannabis Processing"
        actorUserId={QAP_USER}
        actorRole={UserRole.CANNABIS_QAP_COMPLIANCE}
        aal="aal2"
        isSummaryOnly={false}
        canExport={true}
        canSignOff={true}
      />,
    );

    await waitFor(() => {
      expect(getUrls.length).toBe(2); // 1 initial preview + 1 initial overview
    });

    const periodInput = screen.getByTestId('reporting-period-input');
    fireEvent.change(periodInput, { target: { value: '2026-0' } });
    fireEvent.change(periodInput, { target: { value: '2026-09' } });
    // Still only the 2 initial mount GETs
    expect(getUrls.length).toBe(2);

    // Click Load Period for slow 2026-09, then switch to 2026-10 and click Load Period before 2026-09 resolves
    fireEvent.click(screen.getByText('Load Period'));
    await waitFor(() => {
      expect(getUrls.some((u) => u.includes('period=2026-09'))).toBe(true);
    });

    fireEvent.change(periodInput, { target: { value: '2026-10' } });
    fireEvent.click(screen.getByText('Load Period'));
    await waitFor(() => {
      expect(getUrls.some((u) => u.includes('period=2026-10'))).toBe(true);
    });

    // Now resolve stale 2026-09 response with stale period 2026-09; UI must remain on 2026-10
    resolveSlowSepPreview(
      new Response(
        JSON.stringify(
          buildCtlsPreview({
            reportingPeriod: '2026-09',
            ctls: {
              ...preview.ctls,
              reportingPeriod: '2026-09',
              excludedCultivationWasteEventCount: 99,
            },
          }),
        ),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    await waitFor(() => {
      expect(
        screen.getByTestId('cultivation-waste-exclusion-badge').textContent,
      ).toContain('2 event(s)');
    });
  });
});
