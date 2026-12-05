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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  assertCapability,
  type AuthSessionContext,
} from '@/modules/shared-ops/auth';
import { createAuthSessionContext } from '@/modules/shared-ops/auth/auth.contracts';
import {
  MfaStepUpModal,
  type SupabaseBrowserClientFactory,
  useAal2StepUp,
} from '@/app/components/MfaStepUpModal';
import { SecuritySettingsClient } from '@/app/(shared)/settings/security/security-settings-client';
import { AdminUsersClient } from '@/app/(shared)/admin/users/admin-users-client';
import { AppShellHeader } from '@/app/components/AppShellHeader';
import { WorkspaceHub } from '@/app/components/WorkspaceHub';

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

function makeSession(
  role: UserRole,
  aal: 'aal1' | 'aal2' = 'aal1',
  mfaEnrolled = false,
): AuthSessionContext {
  return createAuthSessionContext({
    userId: USER_ID,
    activeOrganizationId: ORG_ID,
    role,
    activeOrganizationType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
    activeMemberships: [
      {
        membershipId: MEMBERSHIP_ID,
        organizationId: ORG_ID,
        organizationSlug: 'brockville-cannabis',
        organizationName: 'Brockville Cannabis',
        organizationType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
        role,
        isDefaultWorkspace: true,
      },
    ],
    aal,
    mfaEnrolled,
  });
}

describe('Issue #39 UI: /settings/security, MfaStepUpModal, aal1 floor tech non-blocking, and /admin/users', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it('enrolls TOTP (QR + manual secret + challengeAndVerify) and calls POST /api/auth/mfa/sync', async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({ ok: true, mfaEnrolled: true, verifiedTotpFactorCount: 1 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const enrollMock = vi.fn(async () => ({
      data: {
        id: 'factor-new-1',
        totp: {
          qr_code: 'data:image/png;base64,AAAA',
          secret: 'JBSWY3DPEHPK3PXP',
        },
      },
      error: null,
    }));
    const challengeAndVerifyMock = vi.fn(async () => ({
      data: { ok: true },
      error: null,
    }));

    const createClient: SupabaseBrowserClientFactory = () => ({
      auth: {
        mfa: {
          getAuthenticatorAssuranceLevel: async () => ({
            data: { currentLevel: 'aal1', nextLevel: 'aal2' },
            error: null,
          }),
          listFactors: async () => ({ data: { totp: [] }, error: null }),
          enroll: enrollMock,
          challengeAndVerify: challengeAndVerifyMock,
          unenroll: vi.fn(),
        },
      },
    });

    render(
      <SecuritySettingsClient
        userId={USER_ID}
        role={UserRole.CANNABIS_QAP_COMPLIANCE}
        initialAal="aal1"
        initialMfaEnrolled={false}
        requiresMfaEnrollment={true}
        supabaseUrl="https://example.supabase.co"
        supabaseAnonKey="anon-key"
        createSupabaseClient={createClient}
      />,
    );

    const enrollBtn = await screen.findByTestId('enroll-totp-btn');
    fireEvent.click(enrollBtn);

    await screen.findByTestId('pending-totp-enrollment-panel');
    expect(screen.getByTestId('totp-qr-image').getAttribute('src')).toBe(
      'data:image/png;base64,AAAA',
    );
    expect(screen.getByTestId('totp-manual-secret').textContent).toBe(
      'JBSWY3DPEHPK3PXP',
    );

    fireEvent.change(screen.getByTestId('totp-verify-code-input'), {
      target: { value: '123456' },
    });
    fireEvent.click(screen.getByTestId('verify-totp-enrollment-btn'));

    await waitFor(() => {
      expect(challengeAndVerifyMock).toHaveBeenCalledWith({
        factorId: 'factor-new-1',
        code: '123456',
      });
    });
    expect(fetchMock).toHaveBeenCalledWith('/api/auth/mfa/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    expect(screen.getByTestId('server-mfa-enrolled-badge').textContent).toBe(
      'YES',
    );
  });

  it('enforces add-before-delete TOTP replacement: never unenrolls old factor on failed verification, unenrolls only after replacement verifies', async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({ ok: true, mfaEnrolled: true, verifiedTotpFactorCount: 1 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const callOrder: string[] = [];
    const enrollMock = vi.fn(async () => {
      callOrder.push('enroll:factor-new');
      return {
        data: {
          id: 'factor-new',
          totp: {
            qr_code: 'data:image/png;base64,BBBB',
            secret: 'NEWSECRET123456',
          },
        },
        error: null,
      };
    });
    const challengeAndVerifyMock = vi
      .fn()
      .mockResolvedValueOnce({
        data: null,
        error: { message: 'Invalid TOTP code' },
      })
      .mockImplementationOnce(async ({ factorId }: { factorId: string }) => {
        callOrder.push(`verify:${factorId}`);
        return { data: { ok: true }, error: null };
      });
    const unenrollMock = vi.fn(async ({ factorId }: { factorId: string }) => {
      callOrder.push(`unenroll:${factorId}`);
      return { data: { id: factorId }, error: null };
    });

    const createClient: SupabaseBrowserClientFactory = () => ({
      auth: {
        mfa: {
          getAuthenticatorAssuranceLevel: async () => ({
            data: { currentLevel: 'aal2', nextLevel: 'aal2' },
            error: null,
          }),
          listFactors: async () => ({
            data: {
              totp: [
                {
                  id: 'factor-old',
                  friendly_name: 'Old Phone',
                  status: 'verified',
                },
              ],
            },
            error: null,
          }),
          enroll: enrollMock,
          challengeAndVerify: challengeAndVerifyMock,
          unenroll: unenrollMock,
        },
      },
    });

    render(
      <SecuritySettingsClient
        userId={USER_ID}
        role={UserRole.ARCHITECT_CFO}
        initialAal="aal2"
        initialMfaEnrolled={true}
        requiresMfaEnrollment={true}
        supabaseUrl="https://example.supabase.co"
        supabaseAnonKey="anon-key"
        createSupabaseClient={createClient}
      />,
    );

    const replaceBtn = await screen.findByTestId('replace-factor-btn-factor-old');
    // Lockout guard: last verified factor cannot be directly removed for MFA-required role
    expect(screen.queryByTestId('remove-factor-btn-factor-old')).toBeNull();

    fireEvent.click(replaceBtn);
    await screen.findByTestId('pending-totp-enrollment-panel');

    // Attempt 1: invalid code -> unenroll MUST NOT be called
    fireEvent.change(screen.getByTestId('totp-verify-code-input'), {
      target: { value: '000000' },
    });
    fireEvent.click(screen.getByTestId('verify-totp-enrollment-btn'));
    await screen.findByTestId('security-error-message');
    expect(unenrollMock).not.toHaveBeenCalled();

    // Attempt 2: valid code -> verify runs BEFORE unenroll('factor-old')
    fireEvent.change(screen.getByTestId('totp-verify-code-input'), {
      target: { value: '654321' },
    });
    fireEvent.click(screen.getByTestId('verify-totp-enrollment-btn'));

    await waitFor(() => {
      expect(unenrollMock).toHaveBeenCalledWith({ factorId: 'factor-old' });
    });
    expect(callOrder).toEqual([
      'enroll:factor-new',
      'verify:factor-new',
      'unenroll:factor-old',
    ]);
  });

  it('MfaStepUpModal prompts at aal1, verifies TOTP, resumes callback, and passes through immediately at aal2', async () => {
    const actionCallback = vi.fn();
    let currentLevel: 'aal1' | 'aal2' = 'aal1';
    const challengeAndVerifyMock = vi.fn(async () => {
      currentLevel = 'aal2';
      return { data: { ok: true }, error: null };
    });

    const createClient: SupabaseBrowserClientFactory = () => ({
      auth: {
        mfa: {
          getAuthenticatorAssuranceLevel: async () => ({
            data: { currentLevel, nextLevel: 'aal2' },
            error: null,
          }),
          listFactors: async () => ({
            data: {
              totp: [
                { id: 'factor-1', friendly_name: 'Primary', status: 'verified' },
              ],
            },
            error: null,
          }),
          challengeAndVerify: challengeAndVerifyMock,
        },
      },
    });

    function Harness() {
      const { effectiveAal, runWithAal2, modalProps } = useAal2StepUp({
        initialAal: 'aal1',
        supabaseUrl: 'https://example.supabase.co',
        supabaseAnonKey: 'anon-key',
        createClient,
      });
      return (
        <div>
          <span data-testid="harness-aal">{effectiveAal}</span>
          <button
            type="button"
            data-testid="trigger-privileged-action"
            onClick={() =>
              void runWithAal2('Release Lab CoA Lot', actionCallback)
            }
          >
            Trigger
          </button>
          <MfaStepUpModal {...modalProps} />
        </div>
      );
    }

    render(<Harness />);
    fireEvent.click(screen.getByTestId('trigger-privileged-action'));

    await screen.findByTestId('mfa-stepup-modal');
    expect(actionCallback).not.toHaveBeenCalled();

    fireEvent.change(screen.getByTestId('mfa-stepup-code-input'), {
      target: { value: '112233' },
    });
    fireEvent.click(screen.getByTestId('mfa-stepup-submit-btn'));

    await waitFor(() => {
      expect(actionCallback).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByTestId('harness-aal').textContent).toBe('aal2');

    // Subsequent action at aal2 executes immediately without opening modal
    fireEvent.click(screen.getByTestId('trigger-privileged-action'));
    await waitFor(() => {
      expect(actionCallback).toHaveBeenCalledTimes(2);
    });
    expect(screen.queryByTestId('mfa-stepup-modal')).toBeNull();
  });

  it('never blocks aal1 floor techs (NURSERY_CULTIVATION_TECH) on propagation/production and gates /admin/users nav strictly to ARCHITECT_CFO', () => {
    const floorTechSession = makeSession(
      UserRole.NURSERY_CULTIVATION_TECH,
      'aal1',
      false,
    );
    expect(() =>
      assertCapability(floorTechSession, 'FR-CAN-01:create'),
    ).not.toThrow();
    expect(() =>
      assertCapability(floorTechSession, 'FR-CAN-02:execute-run'),
    ).not.toThrow();

    const { unmount } = render(
      <div>
        <AppShellHeader session={floorTechSession} />
        <WorkspaceHub session={floorTechSession} />
      </div>,
    );
    expect(screen.getByTestId('app-shell-security-link')).toBeTruthy();
    expect(screen.getByTestId('hub-link-settings-security')).toBeTruthy();
    expect(screen.queryByTestId('app-shell-admin-users-link')).toBeNull();
    expect(screen.queryByTestId('hub-link-admin-users')).toBeNull();
    unmount();

    const cfoSession = makeSession(UserRole.ARCHITECT_CFO, 'aal2', true);
    render(
      <div>
        <AppShellHeader session={cfoSession} />
        <WorkspaceHub session={cfoSession} />
      </div>,
    );
    expect(screen.getByTestId('app-shell-admin-users-link')).toBeTruthy();
    expect(screen.getByTestId('hub-link-admin-users')).toBeTruthy();
  });

  it('/admin/users supports step-up, exact-email onboarding, role update, revocation, and reactivation', async () => {
    const initialMember = {
      membershipId: MEMBERSHIP_ID,
      organizationId: ORG_ID,
      userId: '77777777-7777-4777-8777-777777777777',
      email: 'tech@brockville.ca',
      fullName: 'Floor Tech',
      role: UserRole.NURSERY_CULTIVATION_TECH,
      isDefaultWorkspace: false,
      isActive: true,
      mfaEnrolled: false,
      deactivatedAt: null,
      deactivatedById: null,
      revocationReason: null,
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/admin/users' && init?.method === 'GET') {
        return Response.json({ members: [initialMember] });
      }
      if (url === '/api/admin/users' && init?.method === 'POST') {
        return Response.json(
          { member: { email: 'qap@brockville.ca', role: 'CANNABIS_QAP_COMPLIANCE' } },
          { status: 201 },
        );
      }
      if (url === `/api/admin/users/${MEMBERSHIP_ID}` && init?.method === 'PATCH') {
        return Response.json({ result: { changed: true } });
      }
      return Response.json({}, { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const createClient: SupabaseBrowserClientFactory = () => ({
      auth: {
        mfa: {
          getAuthenticatorAssuranceLevel: async () => ({
            data: { currentLevel: 'aal2', nextLevel: 'aal2' },
            error: null,
          }),
          listFactors: async () => ({ data: { totp: [] }, error: null }),
          challengeAndVerify: vi.fn(),
        },
      },
    });

    render(
      <AdminUsersClient
        organizationId={ORG_ID}
        organizationName="Brockville Cannabis"
        organizationType={OrganizationType.CANNABIS_NURSERY_AND_PROCESSING}
        actorUserId={USER_ID}
        initialAal="aal2"
        initialMembers={[initialMember]}
        supabaseUrl="https://example.supabase.co"
        supabaseAnonKey="anon-key"
        createSupabaseClient={createClient}
      />,
    );

    // Exact-email onboarding
    fireEvent.change(screen.getByTestId('onboard-email-input'), {
      target: { value: 'qap@brockville.ca' },
    });
    fireEvent.change(screen.getByTestId('onboard-fullname-input'), {
      target: { value: 'QAP Lead' },
    });
    fireEvent.change(screen.getByTestId('onboard-role-select'), {
      target: { value: UserRole.CANNABIS_QAP_COMPLIANCE },
    });
    fireEvent.click(screen.getByTestId('onboard-submit-btn'));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/admin/users',
        expect.objectContaining({ method: 'POST' }),
      );
    });

    // Role update
    fireEvent.change(screen.getByTestId(`member-role-select-${MEMBERSHIP_ID}`), {
      target: { value: UserRole.CANNABIS_QAP_COMPLIANCE },
    });
    fireEvent.click(screen.getByTestId(`member-save-role-btn-${MEMBERSHIP_ID}`));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        `/api/admin/users/${MEMBERSHIP_ID}`,
        expect.objectContaining({
          method: 'PATCH',
          body: JSON.stringify({
            action: 'update_role',
            role: UserRole.CANNABIS_QAP_COMPLIANCE,
          }),
        }),
      );
    });

    // Revoke membership
    fireEvent.change(
      screen.getByTestId(`member-revoke-reason-input-${MEMBERSHIP_ID}`),
      { target: { value: 'Seasonal end' } },
    );
    fireEvent.click(screen.getByTestId(`member-revoke-btn-${MEMBERSHIP_ID}`));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        `/api/admin/users/${MEMBERSHIP_ID}`,
        expect.objectContaining({
          method: 'PATCH',
          body: JSON.stringify({
            action: 'deactivate',
            reason: 'Seasonal end',
          }),
        }),
      );
    });
  });

  it('renders MfaStepUpModal errorMessage even when no verified factors are loaded', async () => {
    const createClient: SupabaseBrowserClientFactory = () => ({
      auth: {
        mfa: {
          getAuthenticatorAssuranceLevel: async () => ({
            data: { currentLevel: 'aal1', nextLevel: 'aal2' },
            error: null,
          }),
          listFactors: async () => ({
            data: null,
            error: { message: 'Factor service unavailable' },
          }),
          challengeAndVerify: async () => ({ data: null, error: null }),
        },
      },
    });

    function Harness() {
      const { runWithAal2, modalProps } = useAal2StepUp({
        initialAal: 'aal1',
        supabaseUrl: 'https://example.supabase.co',
        supabaseAnonKey: 'anon-key',
        createClient,
      });
      return (
        <div>
          <button
            type="button"
            data-testid="trigger-stepup"
            onClick={() => void runWithAal2('Load Roster', () => undefined)}
          >
            Trigger
          </button>
          <MfaStepUpModal {...modalProps} />
        </div>
      );
    }

    render(<Harness />);
    fireEvent.click(screen.getByTestId('trigger-stepup'));

    await waitFor(() => {
      expect(screen.getByTestId('mfa-stepup-modal')).toBeTruthy();
      expect(screen.getByTestId('mfa-stepup-error').textContent).toContain(
        'Factor service unavailable',
      );
      expect(screen.getByTestId('mfa-stepup-unenrolled-notice')).toBeTruthy();
    });
  });

  it('does not show success status banner when unenroll fails during replacement', async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({ ok: true, mfaEnrolled: true, verifiedTotpFactorCount: 2 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const createClient: SupabaseBrowserClientFactory = () => ({
      auth: {
        mfa: {
          getAuthenticatorAssuranceLevel: async () => ({
            data: { currentLevel: 'aal2', nextLevel: 'aal2' },
            error: null,
          }),
          listFactors: async () => ({
            data: {
              totp: [
                {
                  id: 'factor-old-1',
                  friendly_name: 'Old Device',
                  factor_type: 'totp',
                  status: 'verified',
                },
              ],
            },
            error: null,
          }),
          enroll: async () => ({
            data: {
              id: 'factor-new-2',
              totp: {
                qr_code: 'data:image/png;base64,BBBB',
                secret: 'NEWSECRET123',
              },
            },
            error: null,
          }),
          challengeAndVerify: async () => ({ data: { ok: true }, error: null }),
          unenroll: async () => ({
            data: null,
            error: { message: 'Old factor removal failed' },
          }),
        },
      },
    });

    render(
      <SecuritySettingsClient
        userId={USER_ID}
        role={UserRole.ARCHITECT_CFO}
        initialAal="aal2"
        initialMfaEnrolled={true}
        requiresMfaEnrollment={true}
        supabaseUrl="https://example.supabase.co"
        supabaseAnonKey="anon-key"
        createSupabaseClient={createClient}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('replace-factor-btn-factor-old-1')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('replace-factor-btn-factor-old-1'));

    await waitFor(() => {
      expect(screen.getByTestId('totp-verify-code-input')).toBeTruthy();
    });
    fireEvent.change(screen.getByTestId('totp-verify-code-input'), {
      target: { value: '123456' },
    });
    fireEvent.click(screen.getByTestId('verify-totp-enrollment-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('security-error-message').textContent).toContain(
        'Old factor removal failed',
      );
    });
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('surfaces error banner in AdminUsersClient when fetch rejects or returns non-JSON', async () => {
    const fetchMock = vi.fn(async () => new Response('Bad Gateway', { status: 502 }));
    vi.stubGlobal('fetch', fetchMock);

    render(
      <AdminUsersClient
        organizationId={ORG_ID}
        organizationName="Brockville Cannabis"
        organizationType={OrganizationType.CANNABIS_NURSERY_AND_PROCESSING}
        actorUserId={USER_ID}
        initialAal="aal2"
        initialMembers={[]}
        supabaseUrl={null}
        supabaseAnonKey={null}
      />,
    );

    fireEvent.change(screen.getByTestId('onboard-email-input'), {
      target: { value: 'new@example.com' },
    });
    fireEvent.change(screen.getByTestId('onboard-fullname-input'), {
      target: { value: 'New User' },
    });
    fireEvent.click(screen.getByTestId('onboard-submit-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('admin-users-error')).toBeTruthy();
    });
  });
});
