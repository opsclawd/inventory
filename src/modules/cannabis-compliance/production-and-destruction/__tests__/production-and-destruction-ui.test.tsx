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
import { UserRole } from '@prisma/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import CannabisDestructionPage from '@/app/(cannabis)/cannabis/destruction/page';
import { DestructionClient } from '@/app/(cannabis)/cannabis/destruction/destruction-client';
import CannabisProductionPage from '@/app/(cannabis)/cannabis/production/page';
import { ProductionClient } from '@/app/(cannabis)/cannabis/production/production-client';
import { AuthError } from '@/modules/shared-ops/auth';
import { PHASE1A_SEED_IDS } from '../../../../../prisma/seed';
import type {
  DestructionOverviewResult,
  ProductionOverviewResult,
} from '../production-and-destruction.contracts';

const resolveAuthMock = vi.hoisted(() => vi.fn());

vi.mock('@/modules/shared-ops/auth', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/modules/shared-ops/auth')>();
  return {
    ...actual,
    resolveAuthSessionContext: resolveAuthMock,
  };
});

const ORG_CANNABIS = PHASE1A_SEED_IDS.orgs.ORG_CANNABIS_NURSERY_PROC;
const TECH_USER = PHASE1A_SEED_IDS.users.nurseryTech;
const QAP_USER = PHASE1A_SEED_IDS.users.cannabisQap;

function buildProductionOverview(): ProductionOverviewResult {
  const runId = '95000000-0000-4000-8000-000000000001';
  const lotId = '96000000-0000-4000-8000-000000000001';
  const strainId = '90000000-0000-4000-8000-000000000001';
  const locId = '40000000-0000-4000-8000-000000000092';

  return {
    organizationId: ORG_CANNABIS,
    organizationName: 'Cannabis Nursery & Processing (Brockville)',
    calendarYear: 2027,
    qapVarianceThresholdBps: 200,
    curingMoistureLossMinBps: 7200,
    curingMoistureLossMaxBps: 8000,
    runs: [
      {
        id: runId,
        organizationId: ORG_CANNABIS,
        runNumber: 'RUN-BROCK-2027-TEST0001',
        runType: 'DRYING_CURING',
        status: 'IN_PROGRESS',
        totalInputMassTenthGrams: '10000',
        totalInputMassKg: '1.0000',
        totalOutputMassTenthGrams: '2000',
        totalOutputMassKg: '0.2000',
        processLossMassTenthGrams: '0',
        destroyedByproductMassTenthGrams: '0',
        unaccountedVarianceTenthGrams: '0',
        variancePercentage: '0.000',
        requiresQapVarianceReview: false,
        qapVarianceReasonNote: null,
        executedByUserId: TECH_USER,
        verifiedByQapUserId: null,
        voidReason: null,
        voidedAt: null,
        reversesProductionRunId: null,
        reversalReasonNote: null,
        derivedOriginRoomCode: 'ROOM_124',
        startedAt: '2027-10-30T14:00:00.000Z',
        completedAt: null,
        inputs: [
          {
            id: '97000000-0000-4000-8000-000000000001',
            productionRunId: runId,
            sourceLotId: lotId,
            sourceLotBarcode: 'LOT-2027-FRESH01',
            sourceLotStage: 'FRESH_HARVEST',
            strainName: 'Pink Kush',
            sourceRoomCode: 'ROOM_124',
            sourceIsGrownOnSite: true,
            sourceCtlsReportingCategory: 'FRESH_CANNABIS',
            consumedMassTenthGrams: '10000',
            consumedMassKg: '1.0000',
            consumedFlowerMassTenthGrams: '10000',
            consumedNonFlowerMassTenthGrams: '0',
            consumedDiscreteUnits: 0,
            consumedTotalThcMg: null,
          },
        ],
        outputs: [],
        canonicalEvents: [],
      },
    ],
    lots: [
      {
        id: lotId,
        organizationId: ORG_CANNABIS,
        lotBarcode: 'LOT-2027-FRESH01',
        strainId,
        strainName: 'Pink Kush',
        parentMotherLotId: null,
        lotStage: 'FRESH_HARVEST',
        trackingUnit: 'TENTH_GRAMS',
        discreteUnits: 0,
        netMassTenthGrams: '10000',
        netMassKg: '1.0000',
        flowerMassTenthGrams: '10000',
        nonFlowerMassTenthGrams: '0',
        totalThcMg: null,
        isGrownOnSite: true,
        roomCode: 'ROOM_124',
        storageLocationId: locId,
        locationBarcode: 'BROCK-CURE-R1-S1-B1',
        complianceHold: false,
        nncpNoticeId: null,
        ctlsReportingCategory: 'FRESH_CANNABIS',
        version: 1,
        createdAt: '2027-10-30T14:00:00.000Z',
        updatedAt: '2027-10-30T14:00:00.000Z',
      },
    ],
    strains: [{ id: strainId, name: 'Pink Kush', lineage: 'OG Kush' }],
    locations: [
      {
        id: locId,
        organizationId: ORG_CANNABIS,
        fullQrBarcode: 'BROCK-CURE-R1-S1-B1',
        siteCode: 'BROCK',
        zoneCode: 'ZONE_BROCKVILLE_FACILITY',
        containerCode: 'CURE',
        allowedOrgType: 'CANNABIS_NURSERY_AND_PROCESSING',
        locationOperationalStatus: 'ACTIVE',
      },
    ],
    microProcessingCapStatus: {
      organizationId: ORG_CANNABIS,
      calendarYear: 2027,
      timestampBasis: 'UTC_COMPLETED_AT',
      annualCapTenthGrams: '24000000',
      annualCapKg: '2400.0000',
      onSiteGrownTenthGrams: '0',
      externalSourcedTenthGrams: '0',
      totalDriedEquivTenthGrams: '0',
      totalDriedEquivKg: '0.0000',
      remainingCapTenthGrams: null,
      remainingCapKg: null,
      externalEntryCount: 0,
      s21_3ExemptionApplies: true,
      exceedsCap: false,
    },
  };
}

function buildDestructionOverview(): DestructionOverviewResult {
  const strainId = '90000000-0000-4000-8000-000000000001';
  const locId = '40000000-0000-4000-8000-000000000092';
  return {
    organizationId: ORG_CANNABIS,
    organizationName: 'Cannabis Nursery & Processing (Brockville)',
    requireSecondWitnessForExciseStampedDestruction: false,
    logs: [],
    lots: [
      {
        id: '98000000-0000-4000-8000-000000000001',
        organizationId: ORG_CANNABIS,
        lotBarcode: 'MOM-VEG001',
        strainId,
        strainName: 'Pink Kush',
        parentMotherLotId: null,
        lotStage: 'VEGETATIVE_BATCH',
        trackingUnit: 'PLANTS',
        discreteUnits: 12,
        netMassTenthGrams: '0',
        netMassKg: '0.0000',
        flowerMassTenthGrams: '0',
        nonFlowerMassTenthGrams: '0',
        totalThcMg: null,
        isGrownOnSite: true,
        roomCode: 'ROOM_124',
        storageLocationId: locId,
        locationBarcode: 'BROCK-PROP-R1-T2',
        complianceHold: false,
        nncpNoticeId: null,
        ctlsReportingCategory: 'VEGETATIVE_PLANTS',
        version: 1,
        createdAt: '2027-10-01T10:00:00.000Z',
        updatedAt: '2027-10-01T10:00:00.000Z',
      },
      {
        id: '98000000-0000-4000-8000-000000000002',
        organizationId: ORG_CANNABIS,
        lotBarcode: 'LOT-2027-PKG01',
        strainId,
        strainName: 'Pink Kush',
        parentMotherLotId: null,
        lotStage: 'PACKAGED_RETAIL_UNIT',
        trackingUnit: 'DISCRETE_UNITS',
        discreteUnits: 50,
        netMassTenthGrams: '1750',
        netMassKg: '0.1750',
        flowerMassTenthGrams: '1750',
        nonFlowerMassTenthGrams: '0',
        totalThcMg: null,
        isGrownOnSite: true,
        roomCode: 'ROOM_124',
        storageLocationId: locId,
        locationBarcode: 'BROCK-CURE-R1-S1-B1',
        complianceHold: false,
        nncpNoticeId: null,
        ctlsReportingCategory: 'PACKAGED_DRIED_AND_FRESH',
        version: 1,
        createdAt: '2027-10-20T10:00:00.000Z',
        updatedAt: '2027-10-20T10:00:00.000Z',
      },
    ],
    witnessCandidates: [
      {
        userId: TECH_USER,
        fullName: 'Nursery Tech',
        role: UserRole.NURSERY_CULTIVATION_TECH,
      },
      {
        userId: QAP_USER,
        fullName: 'Brockville QAP',
        role: UserRole.CANNABIS_QAP_COMPLIANCE,
      },
    ],
  };
}

describe('Issue #24 (FR-CAN-02 & FR-CAN-03): Gloved-Friendly Production & Destruction UI', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    resolveAuthMock.mockReset();
  });

  it('renders /cannabis/production with >=56x56 touch targets, live tenth-gram equation, >2.0% QAP gate banner, and Idempotency-Key mutations', async () => {
    const overview = buildProductionOverview();
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (!init?.method || init.method === 'GET') {
        return new Response(JSON.stringify(overview), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          replayed: false,
          run: { ...overview.runs[0]!, status: 'FINALIZED' },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <ProductionClient
        organizationId={ORG_CANNABIS}
        organizationName="Cannabis Nursery & Processing (Brockville)"
        actorUserId={QAP_USER}
        actorRole={UserRole.CANNABIS_QAP_COMPLIANCE}
        aal="aal2"
        initialOverview={overview}
      />,
    );

    const finalizeBtn = screen.getByTestId(
      'finalize-run-submit',
    ) as HTMLButtonElement;
    expect(finalizeBtn.style.minHeight).toBe('56px');
    expect(finalizeBtn.style.minWidth).toBe('56px');
    expect(screen.getByTestId('s21-3-exemption-badge').textContent).toContain(
      's. 21(3)',
    );
    expect(screen.getByTestId('harvest-room-code-input')).toBeTruthy();
    expect(screen.getByTestId('create-run-started-at')).toBeTruthy();

    // Enter > 2.0% variance (250 on 10,000 = 2.5%) -> triggers QAP variance gate banner
    fireEvent.change(screen.getByTestId('process-loss-input'), {
      target: { value: '7750' },
    });
    fireEvent.change(screen.getByTestId('destroyed-byproduct-input'), {
      target: { value: '0' },
    });
    fireEvent.change(screen.getByTestId('unaccounted-variance-input'), {
      target: { value: '250' },
    });

    await waitFor(() => {
      expect(screen.getByTestId('qap-variance-gate-banner')).toBeTruthy();
    });
    expect(
      screen.getByTestId('mass-balance-equation-bar').textContent,
    ).toContain('2.500%');

    fireEvent.click(screen.getByTestId('place-outputs-hold-toggle'));
    fireEvent.click(finalizeBtn);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/cannabis/production',
        expect.objectContaining({
          method: 'PATCH',
          headers: expect.objectContaining({
            'Idempotency-Key': expect.any(String),
          }),
        }),
      );
    });
  });

  it('renders /cannabis/destruction with 3-stream adaptive fields, distinct witness filtering, packaged units input, and s. 229 attestation', async () => {
    const overview = buildDestructionOverview();
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (!init?.method || init.method === 'GET') {
        return new Response(JSON.stringify(overview), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          replayed: false,
          log: { id: 'log-1' },
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <DestructionClient
        organizationId={ORG_CANNABIS}
        organizationName="Cannabis Nursery & Processing (Brockville)"
        actorUserId={TECH_USER}
        actorRole={UserRole.NURSERY_CULTIVATION_TECH}
        aal="aal2"
        initialOverview={overview}
      />,
    );

    const submitBtn = screen.getByTestId(
      'record-destruction-submit',
    ) as HTMLButtonElement;
    expect(submitBtn.style.minHeight).toBe('56px');
    expect(submitBtn.style.minWidth).toBe('56px');

    // Switch to WHOLE_PLANTS -> witness & plant count appear, self excluded from witness select
    fireEvent.click(screen.getByTestId('stream-pill-WHOLE_PLANTS'));
    expect(screen.getByTestId('destruction-plant-count-input')).toBeTruthy();
    const witnessSelect = screen.getByTestId(
      'destruction-witness-select',
    ) as HTMLSelectElement;
    const optionValues = Array.from(witnessSelect.options).map((o) => o.value);
    expect(optionValues).not.toContain(TECH_USER);
    expect(optionValues).toContain(QAP_USER);

    // Switch to OTHER_CANNABIS -> packaged lot exposes destroyedDiscreteUnits & s. 229 attestation
    fireEvent.click(screen.getByTestId('stream-pill-OTHER_CANNABIS'));
    expect(screen.getByTestId('destruction-net-mass-input')).toBeTruthy();
    expect(screen.getByTestId('destruction-discrete-units-input')).toBeTruthy();
    expect(screen.getByTestId('destruction-attestation-input')).toBeTruthy();

    fireEvent.change(witnessSelect, { target: { value: QAP_USER } });
    fireEvent.change(screen.getByTestId('destruction-net-mass-input'), {
      target: { value: '350' },
    });
    fireEvent.change(screen.getByTestId('destruction-discrete-units-input'), {
      target: { value: '10' },
    });
    fireEvent.change(screen.getByTestId('destruction-reason-input'), {
      target: { value: 'Damaged excise seal' },
    });
    fireEvent.change(screen.getByTestId('destruction-attestation-input'), {
      target: { value: 'Witnessed rendering unusable per s. 229.' },
    });

    fireEvent.click(submitBtn);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/cannabis/destruction',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({
            'Idempotency-Key': expect.any(String),
          }),
        }),
      );
    });
  });

  it('server pages fail closed with Access Denied on missing capability or aal1 MFA for destruction', async () => {
    resolveAuthMock.mockRejectedValueOnce(
      new AuthError(
        'CAPABILITY_FORBIDDEN',
        'Role ONTARIO_STRIPPER lacks FR-CAN-02.',
      ),
    );
    const prodPage = await CannabisProductionPage();
    render(prodPage);
    expect(screen.getByTestId('cannabis-production-unauthorized')).toBeTruthy();

    cleanup();
    resolveAuthMock.mockRejectedValueOnce(
      new AuthError('MFA_AAL2_REQUIRED', 'MFA aal2 required for FR-CAN-03.'),
    );
    const destPage = await CannabisDestructionPage();
    render(destPage);
    expect(
      screen.getByTestId('cannabis-destruction-unauthorized').textContent,
    ).toContain('aal2');
  });

  it('Harvest Intake exposes QrScannerInput and ROOM_124/ROOM_115/ROOM_C/CUSTOM selector, and both clients perform a single GET without initialOverview with zero refetches on selection changes', async () => {
    const prodOverview = buildProductionOverview();
    const destOverview = buildDestructionOverview();

    const prodOverviewMulti: ProductionOverviewResult = {
      ...prodOverview,
      runs: [
        ...prodOverview.runs,
        {
          ...prodOverview.runs[0]!,
          id: '95000000-0000-4000-8000-000000000002',
          runNumber: 'RUN-BROCK-2027-TEST0002',
        },
      ],
    };

    const prodFetchMock = vi.fn(async () => {
      return new Response(JSON.stringify(prodOverviewMulti), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', prodFetchMock);

    render(
      <ProductionClient
        organizationId={ORG_CANNABIS}
        organizationName="Cannabis Nursery & Processing (Brockville)"
        actorUserId={QAP_USER}
        actorRole={UserRole.CANNABIS_QAP_COMPLIANCE}
        aal="aal2"
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('run-card-RUN-BROCK-2027-TEST0002')).toBeTruthy();
    });
    expect(prodFetchMock).toHaveBeenCalledTimes(1);

    // Harvest Intake section includes QrScannerInput and ROOM_124 / ROOM_115 / ROOM_C / CUSTOM selector
    const harvestSection = screen.getByTestId('harvest-intake-section');
    const harvestScanner = within(harvestSection).getByTestId(
      'harvest-qr-scanner',
    );
    expect(
      within(harvestScanner).getByTestId('simulated-barcode-input'),
    ).toBeTruthy();

    const roomSelect = screen.getByTestId(
      'harvest-room-code-input',
    ) as HTMLSelectElement;
    const roomOptions = Array.from(roomSelect.options).map((o) => o.value);
    expect(roomOptions).toEqual(['ROOM_124', 'ROOM_115', 'ROOM_C', 'CUSTOM']);

    fireEvent.change(roomSelect, { target: { value: 'CUSTOM' } });
    expect(screen.getByTestId('harvest-room-code-custom-input')).toBeTruthy();

    // Selecting another run or scanning a barcode does NOT trigger extra GET refetches
    fireEvent.click(screen.getByTestId('run-card-RUN-BROCK-2027-TEST0002'));
    fireEvent.change(
      within(harvestScanner).getByTestId('simulated-barcode-input'),
      { target: { value: 'BROCK-CURE-R1-S1-B1' } },
    );
    fireEvent.click(
      within(harvestScanner).getByTestId('simulated-barcode-submit'),
    );
    expect(prodFetchMock).toHaveBeenCalledTimes(1);

    cleanup();

    const destFetchMock = vi.fn(async () => {
      return new Response(JSON.stringify(destOverview), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', destFetchMock);

    render(
      <DestructionClient
        organizationId={ORG_CANNABIS}
        organizationName="Cannabis Nursery & Processing (Brockville)"
        actorUserId={TECH_USER}
        actorRole={UserRole.NURSERY_CULTIVATION_TECH}
        aal="aal2"
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('destruction-lot-select')).toBeTruthy();
      expect(
        (screen.getByTestId('destruction-lot-select') as HTMLSelectElement)
          .options.length,
      ).toBe(2);
    });
    expect(destFetchMock).toHaveBeenCalledTimes(1);

    // Changing stream & selected lot does NOT trigger extra GET refetches
    fireEvent.click(screen.getByTestId('stream-pill-OTHER_CANNABIS'));
    fireEvent.change(screen.getByTestId('destruction-lot-select'), {
      target: { value: destOverview.lots[1]!.id },
    });
    expect(destFetchMock).toHaveBeenCalledTimes(1);
  });
});
