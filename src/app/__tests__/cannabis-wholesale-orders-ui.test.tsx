// @vitest-environment jsdom
import React from 'react';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseBrowserClientFactory } from '@/app/components/MfaStepUpModal';
import { WholesaleOrdersClient } from '@/app/(cannabis)/cannabis/orders/wholesale-orders-client';
import type {
  EligibleWholesaleLotSummary,
  WholesaleOrderDto,
} from '@/modules/cannabis-compliance/wholesale-orders';

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    refresh: vi.fn(),
    push: vi.fn(),
    replace: vi.fn(),
  }),
}));

const CLONE_LOT_UNTESTED: EligibleWholesaleLotSummary = {
  id: '22222222-2222-4222-8222-222222222222',
  lotBarcode: 'LOT-CLN-UNTESTED',
  strainName: 'Brockville Haze',
  lotStage: 'CLONE_TRAY',
  pathogenStatus: 'UNTESTED',
  complianceHold: false,
  qapReleasedAt: null,
  netMassTenthGrams: '0',
  flowerMassTenthGrams: '0',
  nonFlowerMassTenthGrams: '0',
  discreteUnits: 100,
  eligibleKind: 'CLONE',
  hasNonBlockingPathogenWarning: true,
};

const FLOWER_LOT_RELEASED: EligibleWholesaleLotSummary = {
  id: '11111111-1111-4111-8111-111111111111',
  lotBarcode: 'LOT-FLW-REL',
  strainName: 'Brockville Kush',
  lotStage: 'DRIED_FLOWER',
  pathogenStatus: 'CLEAN',
  complianceHold: false,
  qapReleasedAt: '2026-06-01T12:00:00.000Z',
  netMassTenthGrams: '10000',
  flowerMassTenthGrams: '9000',
  nonFlowerMassTenthGrams: '1000',
  discreteUnits: 0,
  eligibleKind: 'BULK_FLOWER',
  hasNonBlockingPathogenWarning: false,
};

const SAMPLE_ORDER: WholesaleOrderDto = {
  id: 'ord-1',
  organizationId: 'org-1',
  orderNumber: 'B2B-BROCK-2026-0001',
  status: 'INVOICED',
  buyerName: 'Ontario Licensed Processor Inc.',
  buyerLicenseNumber: 'LIC-ON-2026',
  buyerJurisdiction: 'ON',
  buyerAddress: null,
  buyerContactEmail: null,
  invoicedAt: '2026-06-10T12:00:00.000Z',
  shippedAt: null,
  shippedByUserId: null,
  deliveredToPurchaserAt: null,
  voidedAt: null,
  voidReason: null,
  exciseDutyCents: '0',
  subtotalCents: '25000',
  appliedTaxJurisdiction: 'ON',
  appliedTaxRateBps: 1300,
  taxCents: '3250',
  totalCents: '28250',
  amountPaidCents: '0',
  outstandingCents: '28250',
  manifestPdfStorageKey: null,
  manifestPdfSha256Hash: null,
  manifestGeneratedAt: null,
  notes: null,
  createdByUserId: 'user-1',
  version: 1,
  createdAt: '2026-06-10T12:00:00.000Z',
  updatedAt: '2026-06-10T12:00:00.000Z',
  lines: [],
  payments: [],
};

describe('Cannabis Wholesale Orders UI (/cannabis/orders)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it('displays non-blocking pathogen warning when an UNTESTED clone lot is selected', () => {
    render(
      <WholesaleOrdersClient
        organizationId="org-1"
        organizationName="Brockville Cannabis"
        actorRole="CANNABIS_QAP_COMPLIANCE"
        canManageOrders
        canRecordPayments
        initialAal="aal2"
        supabaseUrl="https://example.supabase.co"
        supabaseAnonKey="anon"
        initialOrders={[]}
        initialEligibleLots={[FLOWER_LOT_RELEASED, CLONE_LOT_UNTESTED]}
        appliedGstHstRegistered
      />,
    );

    expect(
      screen.queryByTestId('clone-pathogen-warning-banner'),
    ).toBeNull();

    fireEvent.change(screen.getByTestId('select-eligible-lot'), {
      target: { value: CLONE_LOT_UNTESTED.id },
    });

    const banner = screen.getByTestId('clone-pathogen-warning-banner');
    expect(banner.textContent).toContain('UNTESTED');
    expect(banner.textContent).toContain('LOT-CLN-UNTESTED');
  });

  it('triggers MfaStepUpModal at aal1 before creating order and submits after TOTP verification', async () => {
    let aal: 'aal1' | 'aal2' = 'aal1';
    const createClient: SupabaseBrowserClientFactory = () => ({
      auth: {
        mfa: {
          getAuthenticatorAssuranceLevel: async () => ({
            data: { currentLevel: aal, nextLevel: 'aal2' },
            error: null,
          }),
          listFactors: async () => ({
            data: {
              totp: [
                {
                  id: 'factor-1',
                  friendly_name: 'Auth App',
                  factor_type: 'totp',
                  status: 'verified',
                },
              ],
            },
            error: null,
          }),
          challengeAndVerify: async () => {
            aal = 'aal2';
            return { data: {}, error: null };
          },
        },
      },
    });

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ order: SAMPLE_ORDER, pathogenWarnings: [] }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          orders: [SAMPLE_ORDER],
          eligibleLots: [FLOWER_LOT_RELEASED],
        }),
      });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <WholesaleOrdersClient
        organizationId="org-1"
        organizationName="Brockville Cannabis"
        actorRole="CANNABIS_QAP_COMPLIANCE"
        canManageOrders
        canRecordPayments
        initialAal="aal1"
        supabaseUrl="https://example.supabase.co"
        supabaseAnonKey="anon"
        createSupabaseClient={createClient}
        initialOrders={[]}
        initialEligibleLots={[FLOWER_LOT_RELEASED]}
        appliedGstHstRegistered
      />,
    );

    fireEvent.change(screen.getByPlaceholderText('Ontario Licensed Processor Inc.'), {
      target: { value: 'Ontario Licensed Processor Inc.' },
    });
    fireEvent.change(screen.getByPlaceholderText('LIC-ON-2026-8841'), {
      target: { value: 'LIC-ON-2026' },
    });

    const form = screen.getByTestId('create-wholesale-order-btn').closest('form');
    expect(form).not.toBeNull();
    fireEvent.submit(form!);

    await waitFor(() => {
      expect(screen.getByTestId('mfa-stepup-modal')).toBeTruthy();
    });

    fireEvent.change(screen.getByTestId('mfa-stepup-code-input'), {
      target: { value: '123456' },
    });
    fireEvent.click(screen.getByTestId('mfa-stepup-submit-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('wholesale-orders-status').textContent).toContain(
        'B2B-BROCK-2026-0001',
      );
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('rejects fractional clone quantities without rounding', async () => {
    render(
      <WholesaleOrdersClient
        organizationId="org-1"
        organizationName="Brockville Cannabis"
        actorRole="CANNABIS_QAP_COMPLIANCE"
        canManageOrders
        canRecordPayments
        initialAal="aal2"
        supabaseUrl="https://example.supabase.co"
        supabaseAnonKey="anon"
        initialOrders={[]}
        initialEligibleLots={[CLONE_LOT_UNTESTED]}
        appliedGstHstRegistered
      />,
    );

    fireEvent.change(screen.getByPlaceholderText('Ontario Licensed Processor Inc.'), {
      target: { value: 'Clone Buyer Inc.' },
    });
    fireEvent.change(screen.getByPlaceholderText('LIC-ON-2026-8841'), {
      target: { value: 'LIC-CLONE-1' },
    });
    const qtyInput = screen.getByDisplayValue('100');
    fireEvent.change(qtyInput, { target: { value: '12.5' } });

    const form = screen.getByTestId('create-wholesale-order-btn').closest('form');
    expect(form).not.toBeNull();
    fireEvent.submit(form!);

    await waitFor(() => {
      expect(screen.getByTestId('wholesale-orders-error').textContent).toContain(
        'Clone quantity must be a whole integer.',
      );
    });
  });
});
