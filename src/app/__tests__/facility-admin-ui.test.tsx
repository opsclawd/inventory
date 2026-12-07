// @vitest-environment jsdom
import React from 'react';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import {
  LocationOperationalStatus,
  OrganizationType,
  UserRole,
} from '@prisma/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAuthSessionContext } from '@/modules/shared-ops/auth/auth.contracts';
import type { SupabaseBrowserClientFactory } from '@/app/components/MfaStepUpModal';
import { WorkspaceHub } from '@/app/components/WorkspaceHub';
import { FacilityAdminClient } from '@/app/(cannabis)/cannabis/facility/facility-admin-client';
import type {
  FacilityAlertIncidentFeedItem,
  FacilityEdgeTokenSummary,
  FacilitySiteLocationOption,
} from '@/modules/facility-os/facility-admin.contracts';

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    refresh: vi.fn(),
    replace: vi.fn(),
    push: vi.fn(),
  }),
  redirect: vi.fn(),
}));

const ORG_ID = '22222222-2222-4222-8222-222222222222';
const USER_ID = '33333333-3333-4333-8333-333333333333';
const MEMBERSHIP_ID = '55555555-5555-4555-8555-555555555555';
const LOCATION_ID = '44444444-4444-4444-8444-444444444444';
const TOKEN_ID_1 = '66666666-6666-4666-8666-666666666661';
const TOKEN_ID_2 = '66666666-6666-4666-8666-666666666662';
const INCIDENT_ID = '77777777-7777-4777-8777-777777777777';

const SITE_LOCATIONS: readonly FacilitySiteLocationOption[] = [
  {
    id: LOCATION_ID,
    siteCode: 'BROCK',
    zoneCode: 'BROCK_SITE_FACILITY',
    label: 'Brockville Facility Root',
    locationOperationalStatus: LocationOperationalStatus.PROPOSED_INACTIVE,
  },
];

const INITIAL_INCIDENT: FacilityAlertIncidentFeedItem = {
  id: INCIDENT_ID,
  organizationId: ORG_ID,
  alertRuleId: '88888888-8888-4888-8888-888888888888',
  alertRuleName: 'High Lights-Off RH',
  metric: 'RH_PCT',
  severity: 'CRITICAL',
  deviceId: '99999999-9999-4999-8999-999999999999',
  deviceDisplayName: 'Veg Sensor #1',
  externalDeviceId: 'ha-sensor-veg-1',
  storageLocationId: LOCATION_ID,
  siteCode: 'BROCK',
  zoneCode: 'BROCK_PROP_R1_T2',
  locationLabel: 'Propagation Room 1 Tier 2',
  idempotencyKey: 'alert-ui-1',
  triggeredAt: '2026-12-06T11:30:00.000Z',
  peakValueMilli: 74200,
  acknowledgedAt: null,
  acknowledgedByMembershipId: null,
  acknowledgedByUserId: null,
  resolvedAt: null,
  notes: null,
  createdAt: '2026-12-06T11:30:01.000Z',
};

describe('Facility Admin UI & WorkspaceHub (Issue #40)', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: vi.fn().mockResolvedValue(undefined),
      },
    });
  });

  it('renders /cannabis/facility link in Cannabis WorkspaceHub and omits it in Salvage WorkspaceHub', () => {
    const cannabisSession = createAuthSessionContext({
      userId: USER_ID,
      activeOrganizationId: ORG_ID,
      role: UserRole.CANNABIS_QAP_COMPLIANCE,
      activeOrganizationType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
      activeMemberships: [
        {
          membershipId: MEMBERSHIP_ID,
          organizationId: ORG_ID,
          organizationName: 'Brockville Cannabis',
          organizationSlug: 'brockville-cannabis',
          organizationType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
          role: UserRole.CANNABIS_QAP_COMPLIANCE,
          isDefaultWorkspace: true,
        },
      ],
      aal: 'aal2',
      mfaEnrolled: true,
    });

    const { unmount } = render(<WorkspaceHub session={cannabisSession} />);
    const link = screen.getByTestId('hub-link-cannabis-facility');
    expect(link.getAttribute('href')).toBe('/cannabis/facility');
    unmount();

    const salvageSession = createAuthSessionContext({
      userId: USER_ID,
      activeOrganizationId: ORG_ID,
      role: UserRole.ARCHITECT_CFO,
      activeOrganizationType: OrganizationType.SALVAGE_AND_EXPORT,
      activeMemberships: [
        {
          membershipId: MEMBERSHIP_ID,
          organizationId: ORG_ID,
          organizationName: 'Kemptville Salvage',
          organizationSlug: 'kemptville-salvage',
          organizationType: OrganizationType.SALVAGE_AND_EXPORT,
          role: UserRole.ARCHITECT_CFO,
          isDefaultWorkspace: true,
        },
      ],
      aal: 'aal2',
      mfaEnrolled: true,
    });

    render(<WorkspaceHub session={salvageSession} />);
    expect(screen.queryByTestId('hub-link-cannabis-facility')).toBeNull();
  });

  it('requires aal2 step-up for minting, displays one-time plaintext modal gated by confirmation checkbox, and clears secret on close', async () => {
    let currentAal: 'aal1' | 'aal2' = 'aal1';
    const createMockSupabase: SupabaseBrowserClientFactory = () => ({
      auth: {
        mfa: {
          async getAuthenticatorAssuranceLevel() {
            return {
              data: { currentLevel: currentAal, nextLevel: 'aal2' },
              error: null,
            };
          },
          async listFactors() {
            return {
              data: {
                totp: [
                  {
                    id: 'factor-1',
                    friendly_name: 'QAP Phone',
                    factor_type: 'totp',
                    status: 'verified',
                  },
                ],
              },
              error: null,
            };
          },
          async challengeAndVerify() {
            currentAal = 'aal2';
            return { data: {}, error: null };
          },
        },
      },
    });

    const mintedToken: FacilityEdgeTokenSummary = {
      id: TOKEN_ID_1,
      organizationId: ORG_ID,
      siteLocationId: LOCATION_ID,
      siteCode: 'BROCK',
      siteLocationName: 'Brockville Facility Root',
      serviceUserId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      label: 'Brockville Mini PC #1',
      fingerprint: 'fp_1234567890ab',
      status: 'ACTIVE',
      lastUsedAt: null,
      expiresAt: null,
      revokedAt: null,
      createdAt: '2026-12-06T12:00:00.000Z',
      updatedAt: '2026-12-06T12:00:00.000Z',
    };

    const rawToken = `fos_edge_${'a'.repeat(64)}`;
    const fetchMock = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        token: mintedToken,
        rawToken,
        auditId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <FacilityAdminClient
        organizationId={ORG_ID}
        organizationName="Brockville Cannabis"
        actorRole={UserRole.CANNABIS_QAP_COMPLIANCE}
        initialAal="aal1"
        canManageTokens={true}
        canAcknowledgeIncidents={true}
        initialTokens={[]}
        initialSiteLocations={SITE_LOCATIONS}
        initialIncidents={[INITIAL_INCIDENT]}
        supabaseUrl="https://supabase.local"
        supabaseAnonKey="anon-key"
        createSupabaseClient={createMockSupabase}
      />,
    );

    expect(screen.getByTestId('facility-telemetry-notice').textContent).toContain(
      'Home Assistant',
    );

    fireEvent.change(screen.getByTestId('mint-token-label'), {
      target: { value: 'Brockville Mini PC #1' },
    });
    fireEvent.click(screen.getByTestId('mint-token-submit'));

    // MFA step-up modal appears because initialAal is aal1
    const totpInput = await screen.findByPlaceholderText('123456');
    fireEvent.change(totpInput, { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: /Verify & Continue/i }));

    // One-time plaintext modal opens after mint succeeds
    const plaintextEl = await screen.findByTestId('edge-token-plaintext-value');
    expect(plaintextEl.textContent).toBe(rawToken);

    const closeBtn = screen.getByTestId(
      'edge-token-reveal-close-btn',
    ) as HTMLButtonElement;
    expect(closeBtn.disabled).toBe(true);

    fireEvent.click(screen.getByTestId('edge-token-copy-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('edge-token-copy-btn').textContent).toBe(
        'Copied',
      );
    });

    fireEvent.click(screen.getByTestId('edge-token-confirm-checkbox'));
    expect(closeBtn.disabled).toBe(false);

    fireEvent.click(closeBtn);
    await waitFor(() => {
      expect(screen.queryByTestId('edge-token-reveal-modal')).toBeNull();
      expect(screen.queryByText(rawToken)).toBeNull();
    });

    expect(screen.getByTestId(`edge-token-row-${TOKEN_ID_1}`)).toBeTruthy();
  });

  it('supports rotate, revoke, and alert incident acknowledgment flows', async () => {
    const activeToken: FacilityEdgeTokenSummary = {
      id: TOKEN_ID_1,
      organizationId: ORG_ID,
      siteLocationId: LOCATION_ID,
      siteCode: 'BROCK',
      siteLocationName: 'Brockville Facility Root',
      serviceUserId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      label: 'Brockville Mini PC #1',
      fingerprint: 'fp_111111111111',
      status: 'ACTIVE',
      lastUsedAt: null,
      expiresAt: null,
      revokedAt: null,
      createdAt: '2026-12-06T12:00:00.000Z',
      updatedAt: '2026-12-06T12:00:00.000Z',
    };

    const revokedToken: FacilityEdgeTokenSummary = {
      ...activeToken,
      status: 'REVOKED',
      revokedAt: '2026-12-06T12:05:00.000Z',
    };

    const replacementToken: FacilityEdgeTokenSummary = {
      ...activeToken,
      id: TOKEN_ID_2,
      fingerprint: 'fp_222222222222',
    };

    const replacementRevoked: FacilityEdgeTokenSummary = {
      ...replacementToken,
      status: 'REVOKED',
      revokedAt: '2026-12-06T12:06:00.000Z',
    };

    const ackedIncident: FacilityAlertIncidentFeedItem = {
      ...INITIAL_INCIDENT,
      acknowledgedAt: '2026-12-06T12:07:00.000Z',
      acknowledgedByMembershipId: MEMBERSHIP_ID,
      acknowledgedByUserId: USER_ID,
      notes: 'Checked room dehumidifier',
    };

    const rotatedRawToken = `fos_edge_${'b'.repeat(64)}`;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          revokedToken,
          newToken: replacementToken,
          rawToken: rotatedRawToken,
          auditId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          changed: true,
          token: replacementRevoked,
          auditId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          changed: true,
          incident: ackedIncident,
          auditId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
        }),
      });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <FacilityAdminClient
        organizationId={ORG_ID}
        organizationName="Brockville Cannabis"
        actorRole={UserRole.ARCHITECT_CFO}
        initialAal="aal2"
        canManageTokens={true}
        canAcknowledgeIncidents={true}
        initialTokens={[activeToken]}
        initialSiteLocations={SITE_LOCATIONS}
        initialIncidents={[INITIAL_INCIDENT]}
        supabaseUrl={null}
        supabaseAnonKey={null}
      />,
    );

    // Rotate token
    fireEvent.click(screen.getByTestId(`rotate-token-btn-${TOKEN_ID_1}`));
    const rotatedPlaintext = await screen.findByTestId(
      'edge-token-plaintext-value',
    );
    expect(rotatedPlaintext.textContent).toBe(rotatedRawToken);
    fireEvent.click(screen.getByTestId('edge-token-confirm-checkbox'));
    fireEvent.click(screen.getByTestId('edge-token-reveal-close-btn'));

    // Revoke replacement token
    fireEvent.click(screen.getByTestId(`revoke-token-btn-${TOKEN_ID_2}`));
    await waitFor(() => {
      const revokeBtn = screen.getByTestId(
        `revoke-token-btn-${TOKEN_ID_2}`,
      ) as HTMLButtonElement;
      expect(revokeBtn.disabled).toBe(true);
    });

    // Acknowledge incident
    fireEvent.change(screen.getByTestId(`ack-notes-input-${INCIDENT_ID}`), {
      target: { value: 'Checked room dehumidifier' },
    });
    fireEvent.click(screen.getByTestId(`ack-incident-btn-${INCIDENT_ID}`));

    const ackMeta = await screen.findByTestId(
      `incident-ack-meta-${INCIDENT_ID}`,
    );
    expect(ackMeta.textContent).toContain(MEMBERSHIP_ID);
    expect(ackMeta.textContent).toContain('Checked room dehumidifier');
  });
});
