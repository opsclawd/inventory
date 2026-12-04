// @vitest-environment jsdom
import React from 'react';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { OrganizationType, UserRole } from '@prisma/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PropagationClient } from '@/app/(cannabis)/cannabis/propagation/propagation-client';
import CannabisPropagationPage from '@/app/(cannabis)/cannabis/propagation/page';
import { AuthError } from '@/modules/shared-ops/auth';
import { PHASE1A_SEED_IDS } from '../../../../../prisma/seed';
import type { PropagationOverviewResult } from '../propagation.contracts';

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

function buildOverview(): PropagationOverviewResult {
  return {
    organizationId: ORG_CANNABIS,
    organizationName: 'Cannabis Nursery & Processing (Brockville)',
    strains: [
      {
        id: '90000000-0000-4000-8000-000000000001',
        organizationId: ORG_CANNABIS,
        name: 'Pink Kush',
        lineage: 'OG Kush',
        targetThcPct: '24.50',
        targetTerpeneProfile: 'Myrcene',
        createdAt: '2026-12-01T10:00:00.000Z',
      },
    ],
    mothers: [
      {
        id: '91000000-0000-4000-8000-000000000001',
        organizationId: ORG_CANNABIS,
        lotBarcode: 'MOM-CLEAN001',
        strainId: '90000000-0000-4000-8000-000000000001',
        strainName: 'Pink Kush',
        parentMotherLotId: null,
        parentMotherLotBarcode: null,
        lotStage: 'MOTHER_PLANT',
        pathogenStatus: 'CLEAN',
        pathogenTestedAt: '2026-12-01T09:00:00.000Z',
        trackingUnit: 'PLANTS',
        discreteUnits: 1,
        canopyAreaSqCm: 100_000,
        canopyAreaSqmFormatted: '10.0000',
        roomCode: 'MOTHER',
        storageLocationId: '40000000-0000-4000-8000-000000000009',
        locationBarcode: 'BROCK-PROP-R1-T2',
        complianceHold: false,
        version: 1,
        createdAt: '2026-12-01T09:00:00.000Z',
        updatedAt: '2026-12-01T09:00:00.000Z',
      },
      {
        id: '91000000-0000-4000-8000-000000000002',
        organizationId: ORG_CANNABIS,
        lotBarcode: 'MOM-HLVD9999',
        strainId: '90000000-0000-4000-8000-000000000001',
        strainName: 'Pink Kush',
        parentMotherLotId: null,
        parentMotherLotBarcode: null,
        lotStage: 'MOTHER_PLANT',
        pathogenStatus: 'QUARANTINED_POSITIVE',
        pathogenTestedAt: '2026-12-01T09:30:00.000Z',
        trackingUnit: 'PLANTS',
        discreteUnits: 1,
        canopyAreaSqCm: 100_000,
        canopyAreaSqmFormatted: '10.0000',
        roomCode: 'MOTHER',
        storageLocationId: '40000000-0000-4000-8000-000000000009',
        locationBarcode: 'BROCK-PROP-R1-T2',
        complianceHold: true,
        version: 1,
        createdAt: '2026-12-01T09:30:00.000Z',
        updatedAt: '2026-12-01T09:30:00.000Z',
      },
    ],
    activeLots: [
      {
        id: '91000000-0000-4000-8000-000000000001',
        organizationId: ORG_CANNABIS,
        lotBarcode: 'MOM-CLEAN001',
        strainId: '90000000-0000-4000-8000-000000000001',
        strainName: 'Pink Kush',
        parentMotherLotId: null,
        parentMotherLotBarcode: null,
        lotStage: 'MOTHER_PLANT',
        pathogenStatus: 'CLEAN',
        pathogenTestedAt: '2026-12-01T09:00:00.000Z',
        trackingUnit: 'PLANTS',
        discreteUnits: 1,
        canopyAreaSqCm: 100_000,
        canopyAreaSqmFormatted: '10.0000',
        roomCode: 'MOTHER',
        storageLocationId: '40000000-0000-4000-8000-000000000009',
        locationBarcode: 'BROCK-PROP-R1-T2',
        complianceHold: false,
        version: 1,
        createdAt: '2026-12-01T09:00:00.000Z',
        updatedAt: '2026-12-01T09:00:00.000Z',
      },
    ],
    locations: [
      {
        id: '40000000-0000-4000-8000-000000000009',
        organizationId: ORG_CANNABIS,
        fullQrBarcode: 'BROCK-PROP-R1-T2',
        siteCode: 'BROCK',
        zoneCode: 'ZONE_BROCKVILLE_FACILITY',
        containerCode: 'PROP',
        rackCode: 'R1',
        shelfCode: 'T2',
        binCode: 'B01',
        allowedOrgType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
        locationOperationalStatus: 'ACTIVE',
      },
    ],
    canopyMeter: {
      organizationId: ORG_CANNABIS,
      totalActiveAreaSqCm: 200_000,
      totalActiveAreaSqm: 20,
      totalActiveAreaSqmFormatted: '20.0000',
      maxCanopySqCm: 8_000_000,
      maxCanopySqm: 800,
      remainingAreaSqCm: 7_800_000,
      remainingAreaSqm: 780,
      utilizationBps: 250,
      utilizationPct: 2.5,
      activeLotCount: 2,
      activePlantCount: 2,
      roomBreakdown: [
        {
          roomCode: 'MOTHER',
          lotCount: 2,
          totalPlantCount: 2,
          totalAreaSqCm: 200_000,
          totalAreaSqm: 20,
          totalAreaSqmFormatted: '20.0000',
        },
      ],
    },
  };
}

describe('Issue #23 (FR-CAN-01): Gloved-Friendly Nursery Propagation UI', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    resolveAuthMock.mockReset();
  });

  it('renders 56x56 touch targets, live 800 m² canopy meter, blocks QUARANTINED_POSITIVE scan, and spawns clones with QR/ZPL links', async () => {
    const initial = buildOverview();
    const spawnedLotId = '92000000-0000-4000-8000-000000000001';
    const updatedOverview: PropagationOverviewResult = {
      ...initial,
      canopyMeter: {
        ...initial.canopyMeter,
        totalActiveAreaSqCm: 220_000,
        totalActiveAreaSqm: 22,
        totalActiveAreaSqmFormatted: '22.0000',
      },
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('view=overview')) {
        return new Response(JSON.stringify(updatedOverview), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            replayed: false,
            lot: {
              ...initial.mothers[0]!,
              id: spawnedLotId,
              lotBarcode: 'LOT-2026-CLONE001',
              lotStage: 'CLONE_TRAY',
              discreteUnits: 24,
            },
            canopyMeter: updatedOverview.canopyMeter,
            labels: {
              code: 'LOT-2026-CLONE001',
              gridPreset: '12_UP_3X4',
              punchStyle: 'SINGLE_OVAL_SLOT_15X4MM',
              pageCount: 1,
              tagCount: 1,
              qrSheetSvgPages: ['<svg></svg>'],
              qrSheetPdfBase64: Buffer.from('%PDF-1.4').toString('base64'),
              zpl: '^XA^FDLOT-2026-CLONE001^FS^XZ',
            },
            warnings: [],
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <PropagationClient
        organizationId={ORG_CANNABIS}
        organizationName="Cannabis Nursery & Processing (Brockville)"
        actorRole={UserRole.NURSERY_CULTIVATION_TECH}
        aal="aal1"
        initialOverview={initial}
      />,
    );

    const progress = screen.getByTestId('canopy-utilization-bar');
    expect(progress.getAttribute('aria-valuemax')).toBe('800');
    expect(screen.getByTestId('canopy-meter-summary').textContent).toContain(
      '20.0000 m²',
    );

    const submitBtn = screen.getByTestId(
      'propagate-clones-submit',
    ) as HTMLButtonElement;
    expect(submitBtn.style.minHeight).toBe('56px');
    expect(submitBtn.style.minWidth).toBe('56px');
    expect(submitBtn.disabled).toBe(false);

    // Scan quarantined mother via QrScannerInput -> blocks submit & shows alert
    const scannerInput = screen.getByTestId('simulated-barcode-input');
    const scannerSubmit = screen.getByTestId('simulated-barcode-submit');
    fireEvent.change(scannerInput, { target: { value: 'MOM-HLVD9999' } });
    fireEvent.click(scannerSubmit);

    await waitFor(() => {
      expect(screen.getByTestId('quarantine-block-banner')).toBeTruthy();
    });
    expect(submitBtn.disabled).toBe(true);

    // Tap CLEAN mother card and spawn clone tray
    fireEvent.click(screen.getByTestId('mother-card-MOM-CLEAN001'));
    expect(submitBtn.disabled).toBe(false);
    fireEvent.click(submitBtn);

    await waitFor(() => {
      expect(screen.getByTestId('print-qr-pdf-btn')).toBeTruthy();
    });
    expect(screen.getByTestId('zpl-preview-text').textContent).toContain(
      'LOT-2026-CLONE001',
    );
    expect(screen.getByTestId('canopy-meter-summary').textContent).toContain(
      '22.0000 m²',
    );
  });

  it('server page renders Access Denied when caller lacks FR-CAN-01 capability', async () => {
    resolveAuthMock.mockRejectedValueOnce(
      new AuthError(
        'CAPABILITY_FORBIDDEN',
        'Role ONTARIO_STRIPPER lacks FR-CAN-01.',
      ),
    );
    const element = await CannabisPropagationPage();
    render(element);
    expect(
      screen.getByTestId('cannabis-propagation-unauthorized'),
    ).toBeTruthy();
  });
});
