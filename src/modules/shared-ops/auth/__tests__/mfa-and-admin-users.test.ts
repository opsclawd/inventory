import { OrganizationType, UserRole } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import {
  AuthError,
  type AuthRepository,
  type AuthSessionContext,
  type BootstrapUserRecord,
  type OrganizationMemberSummary,
  type SupabaseAdminAuthPort,
} from '../auth.contracts';
import { createAuthSessionContext } from '../auth.contracts';
import {
  resolveSessionFromBootstrapRecord,
  assertCapability,
} from '../auth-context';
import { handleMfaSyncPost } from '../mfa-sync.handler';
import {
  listOrganizationMembers,
  onboardOrganizationMemberByEmail,
  updateOrganizationMembershipRole,
} from '../admin-users.use-case';
import {
  handleAdminUserMembershipPatch,
  handleAdminUsersGet,
  handleAdminUsersPost,
} from '../admin-users.handler';

const ORG_SALVAGE_ID = '11111111-1111-4111-8111-111111111111';
const ORG_CANNABIS_ID = '22222222-2222-4222-8222-222222222222';
const CFO_USER_ID = '33333333-3333-4333-8333-333333333333';
const TARGET_USER_ID = '44444444-4444-4444-8444-444444444444';
const MEMBERSHIP_ID = '55555555-5555-4555-8555-555555555555';
const AUDIT_ID = '66666666-6666-4666-8666-666666666666';

function makeSession(overrides?: Partial<AuthSessionContext>): AuthSessionContext {
  return createAuthSessionContext({
    userId: overrides?.userId ?? CFO_USER_ID,
    activeOrganizationId: overrides?.activeOrganizationId ?? ORG_CANNABIS_ID,
    role: overrides?.role ?? UserRole.ARCHITECT_CFO,
    activeOrganizationType:
      overrides?.activeOrganizationType ??
      OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
    activeMemberships: overrides?.activeMemberships ?? [
      {
        membershipId: MEMBERSHIP_ID,
        organizationId: ORG_CANNABIS_ID,
        organizationSlug: 'brockville-cannabis',
        organizationName: 'Brockville Cannabis',
        organizationType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
        role: overrides?.role ?? UserRole.ARCHITECT_CFO,
        isDefaultWorkspace: true,
      },
    ],
    aal: overrides?.aal ?? 'aal2',
    mfaEnrolled: overrides?.mfaEnrolled ?? true,
  });
}

function makeBootstrap(mfaEnrolled: boolean): BootstrapUserRecord {
  return {
    userId: CFO_USER_ID,
    isActive: true,
    mfaEnrolled,
    memberships: [
      {
        membershipId: MEMBERSHIP_ID,
        organizationId: ORG_CANNABIS_ID,
        organizationSlug: 'brockville-cannabis',
        organizationName: 'Brockville Cannabis',
        organizationType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
        organizationIsActive: true,
        role: UserRole.CANNABIS_QAP_COMPLIANCE,
        isDefaultWorkspace: true,
        isActive: true,
      },
    ],
  };
}

describe('Issue #39: allowPendingMfaEnrollment & server-verified MFA sync', () => {
  it('blocks MFA_ENROLLMENT_REQUIRED by default but allows /settings/security bootstrap while assertCapability still rejects', () => {
    const bootstrap = makeBootstrap(false);

    expect(() =>
      resolveSessionFromBootstrapRecord({
        userId: CFO_USER_ID,
        aal: 'aal1',
        bootstrap,
      }),
    ).toThrowError(AuthError);

    try {
      resolveSessionFromBootstrapRecord({
        userId: CFO_USER_ID,
        aal: 'aal1',
        bootstrap,
      });
    } catch (err) {
      expect((err as AuthError).code).toBe('MFA_ENROLLMENT_REQUIRED');
    }

    const pendingSession = resolveSessionFromBootstrapRecord({
      userId: CFO_USER_ID,
      aal: 'aal1',
      bootstrap,
      allowPendingMfaEnrollment: true,
    });
    expect(pendingSession.mfaEnrolled).toBe(false);
    expect(pendingSession.role).toBe(UserRole.CANNABIS_QAP_COMPLIANCE);

    expect(() => assertCapability(pendingSession, 'FR-CAN-04:read')).toThrowError(
      AuthError,
    );
  });

  it('POST /api/auth/mfa/sync derives mfaEnrolled strictly from server-side Supabase listFactors() and ignores client body', async () => {
    const syncSpy = vi.fn(async (_userId: string, val: boolean) => val);
    const repo: AuthRepository = {
      findActiveUserBootstrap: async () => makeBootstrap(false),
      recordWorkspaceSwitch: async () => undefined,
      deactivateOrganizationMembership: async () => {
        throw new Error('unused');
      },
      reactivateOrganizationMembership: async () => {
        throw new Error('unused');
      },
      syncUserMfaEnrolled: syncSpy,
    };

    // Case 1: Client sends mfaEnrolled: true in body, but Supabase has 0 verified factors -> syncs false
    const resFalse = await handleMfaSyncPost(
      new Request('http://localhost/api/auth/mfa/sync', {
        method: 'POST',
        body: JSON.stringify({ mfaEnrolled: true }),
      }),
      {
        env: {
          NEXT_PUBLIC_SUPABASE_URL: 'https://example.supabase.co',
          NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon-key',
        },
        getCookieStore: async () => ({
          getAll: () => [],
          set: () => undefined,
        }),
        resolveSession: async () =>
          makeSession({ aal: 'aal1', mfaEnrolled: false }),
        repository: repo,
        revalidate: () => undefined,
        supabaseClientFactory: () => ({
          auth: {
            getUser: async () => ({
              data: { user: { id: CFO_USER_ID } },
              error: null,
            }),
            getClaims: async () => ({ data: null, error: null }),
            mfa: {
              listFactors: async () => ({
                data: { totp: [{ id: 'f1', status: 'unverified' }] },
                error: null,
              }),
            },
          },
        }),
      },
    );
    expect(resFalse.status).toBe(200);
    expect(await resFalse.json()).toEqual({
      ok: true,
      mfaEnrolled: false,
      verifiedTotpFactorCount: 0,
    });
    expect(syncSpy).toHaveBeenCalledWith(CFO_USER_ID, false);

    // Case 2: Supabase has 1 verified TOTP factor -> syncs true
    const resTrue = await handleMfaSyncPost(
      new Request('http://localhost/api/auth/mfa/sync', { method: 'POST' }),
      {
        env: {
          NEXT_PUBLIC_SUPABASE_URL: 'https://example.supabase.co',
          NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon-key',
        },
        getCookieStore: async () => ({
          getAll: () => [],
          set: () => undefined,
        }),
        resolveSession: async () =>
          makeSession({ aal: 'aal1', mfaEnrolled: false }),
        repository: repo,
        revalidate: () => undefined,
        supabaseClientFactory: () => ({
          auth: {
            getUser: async () => ({
              data: { user: { id: CFO_USER_ID } },
              error: null,
            }),
            getClaims: async () => ({ data: null, error: null }),
            mfa: {
              listFactors: async () => ({
                data: { totp: [{ id: 'f1', status: 'verified' }] },
                error: null,
              }),
            },
          },
        }),
      },
    );
    expect(resTrue.status).toBe(200);
    expect(await resTrue.json()).toEqual({
      ok: true,
      mfaEnrolled: true,
      verifiedTotpFactorCount: 1,
    });
    expect(syncSpy).toHaveBeenLastCalledWith(CFO_USER_ID, true);
  });
});

describe('Issue #39: /admin/users RBAC, role update, revocation, and exact-email onboarding', () => {
  function makeAdminRepo(
    overrides?: Partial<AuthRepository>,
  ): AuthRepository {
    const members: OrganizationMemberSummary[] = [
      {
        membershipId: MEMBERSHIP_ID,
        organizationId: ORG_CANNABIS_ID,
        userId: CFO_USER_ID,
        email: 'cfo@brockville.ca',
        fullName: 'Chief Financial Officer',
        role: UserRole.ARCHITECT_CFO,
        isDefaultWorkspace: true,
        isActive: true,
        mfaEnrolled: true,
        deactivatedAt: null,
        deactivatedById: null,
        revocationReason: null,
      },
    ];
    return {
      findActiveUserBootstrap: async () => makeBootstrap(true),
      recordWorkspaceSwitch: async () => undefined,
      deactivateOrganizationMembership: async (input) => ({
        changed: true,
        auditId: input.auditId,
        membership: {
          id: input.membershipId,
          organizationId: input.actorContext.organizationId,
          userId: TARGET_USER_ID,
          role: UserRole.NURSERY_CULTIVATION_TECH,
          isDefaultWorkspace: false,
          isActive: false,
          deactivatedAt: input.occurredAt,
          deactivatedById: input.actorContext.userId,
          revocationReason: input.reason,
        },
      }),
      reactivateOrganizationMembership: async (input) => ({
        changed: true,
        auditId: input.auditId,
        membership: {
          id: input.membershipId,
          organizationId: input.actorContext.organizationId,
          userId: TARGET_USER_ID,
          role: UserRole.NURSERY_CULTIVATION_TECH,
          isDefaultWorkspace: false,
          isActive: true,
          deactivatedAt: null,
          deactivatedById: null,
          revocationReason: null,
        },
      }),
      listOrganizationMembers: async () => members,
      updateOrganizationMembershipRole: async (input) => ({
        changed: true,
        auditId: input.auditId,
        previousRole: UserRole.NURSERY_CULTIVATION_TECH,
        membership: {
          id: input.membershipId,
          organizationId: input.actorContext.organizationId,
          userId: TARGET_USER_ID,
          role: input.nextRole,
          isDefaultWorkspace: false,
          isActive: true,
          deactivatedAt: null,
          deactivatedById: null,
          revocationReason: null,
        },
      }),
      onboardOrganizationMember: async (input) => ({
        membershipId: MEMBERSHIP_ID,
        organizationId: input.actorContext.organizationId,
        userId: input.provisionedUserId ?? TARGET_USER_ID,
        email: input.email,
        fullName: input.fullName,
        role: input.role,
        isActive: true,
        mfaEnrolled: false,
        createdUser: input.provisionedUserId !== null,
      }),
      ...overrides,
    };
  }

  it('requires aal2 and ARCHITECT_CFO for listOrganizationMembers, updateOrganizationMembershipRole, and onboardOrganizationMemberByEmail', async () => {
    const repo = makeAdminRepo();
    const aal1Cfo = makeSession({ aal: 'aal1' });
    const aal2Qap = makeSession({
      aal: 'aal2',
      role: UserRole.CANNABIS_QAP_COMPLIANCE,
    });
    const adminAuth: SupabaseAdminAuthPort = {
      provisionOrInviteUserByEmail: async () => ({
        kind: 'created',
        userId: TARGET_USER_ID,
      }),
      deleteProvisionedUser: async () => undefined,
    };

    await expect(
      listOrganizationMembers(aal1Cfo, { repository: repo }),
    ).rejects.toMatchObject({ code: 'MFA_AAL2_REQUIRED', status: 403 });

    await expect(
      listOrganizationMembers(aal2Qap, { repository: repo }),
    ).rejects.toMatchObject({ code: 'CAPABILITY_FORBIDDEN', status: 403 });

    await expect(
      updateOrganizationMembershipRole(
        aal1Cfo,
        MEMBERSHIP_ID,
        UserRole.NURSERY_CULTIVATION_TECH,
        { repository: repo },
      ),
    ).rejects.toMatchObject({ code: 'MFA_AAL2_REQUIRED', status: 403 });

    await expect(
      onboardOrganizationMemberByEmail(
        aal1Cfo,
        {
          email: 'tech@brockville.ca',
          fullName: 'Floor Tech',
          role: UserRole.NURSERY_CULTIVATION_TECH,
        },
        { repository: repo, adminAuth },
      ),
    ).rejects.toMatchObject({ code: 'MFA_AAL2_REQUIRED', status: 403 });
  });

  it('rejects incompatible org-type roles and EDGE_GATEWAY during role update and onboarding', async () => {
    const repo = makeAdminRepo();
    const aal2CfoCannabis = makeSession({
      aal: 'aal2',
      activeOrganizationId: ORG_CANNABIS_ID,
      activeOrganizationType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
    });
    const adminAuth: SupabaseAdminAuthPort = {
      provisionOrInviteUserByEmail: async () => ({
        kind: 'created',
        userId: TARGET_USER_ID,
      }),
      deleteProvisionedUser: async () => undefined,
    };

    await expect(
      updateOrganizationMembershipRole(
        aal2CfoCannabis,
        MEMBERSHIP_ID,
        UserRole.ONTARIO_STRIPPER,
        { repository: repo },
      ),
    ).rejects.toMatchObject({ code: 'CAPABILITY_FORBIDDEN', status: 403 });

    await expect(
      updateOrganizationMembershipRole(
        aal2CfoCannabis,
        MEMBERSHIP_ID,
        UserRole.EDGE_GATEWAY,
        { repository: repo },
      ),
    ).rejects.toMatchObject({ code: 'CAPABILITY_FORBIDDEN', status: 403 });

    await expect(
      onboardOrganizationMemberByEmail(
        aal2CfoCannabis,
        {
          email: 'buyer@salvage.ca',
          fullName: 'Salvage Buyer',
          role: UserRole.OVERSEAS_B2B_BUYER,
        },
        { repository: repo, adminAuth },
      ),
    ).rejects.toMatchObject({ code: 'CAPABILITY_FORBIDDEN', status: 403 });
  });

  it('rolls back newly provisioned Supabase Auth user if DB onboarding fails (e.g. duplicate or DB error)', async () => {
    const deleteSpy = vi.fn(async () => undefined);
    const adminAuth: SupabaseAdminAuthPort = {
      provisionOrInviteUserByEmail: async () => ({
        kind: 'created',
        userId: TARGET_USER_ID,
      }),
      deleteProvisionedUser: deleteSpy,
    };
    const repo = makeAdminRepo({
      onboardOrganizationMember: async () => {
        throw new AuthError('MEMBERSHIP_ALREADY_EXISTS', 'Already exists');
      },
    });

    await expect(
      onboardOrganizationMemberByEmail(
        makeSession({ aal: 'aal2' }),
        {
          email: 'tech@brockville.ca',
          fullName: 'Floor Tech',
          role: UserRole.NURSERY_CULTIVATION_TECH,
        },
        { repository: repo, adminAuth, generateAuditId: () => AUDIT_ID },
      ),
    ).rejects.toMatchObject({ code: 'MEMBERSHIP_ALREADY_EXISTS', status: 409 });

    expect(deleteSpy).toHaveBeenCalledWith(TARGET_USER_ID);
  });

  it('attaches existing auth user by exact email without exposing cross-org enumeration', async () => {
    const onboardSpy = vi.fn(async (input) => ({
      membershipId: MEMBERSHIP_ID,
      organizationId: ORG_SALVAGE_ID,
      userId: TARGET_USER_ID,
      email: input.email,
      fullName: input.fullName,
      role: input.role,
      isActive: true,
      mfaEnrolled: true,
      createdUser: false,
    }));
    const repo = makeAdminRepo({ onboardOrganizationMember: onboardSpy });
    const adminAuth: SupabaseAdminAuthPort = {
      provisionOrInviteUserByEmail: async () => ({
        kind: 'already_exists',
        userId: null,
      }),
      deleteProvisionedUser: async () => undefined,
    };

    const salvageCfo = makeSession({
      aal: 'aal2',
      activeOrganizationId: ORG_SALVAGE_ID,
      activeOrganizationType: OrganizationType.SALVAGE_AND_EXPORT,
    });

    const result = await onboardOrganizationMemberByEmail(
      salvageCfo,
      {
        email: '  Existing.Operator@Example.CA ',
        fullName: 'Existing Operator',
        role: UserRole.HUNTER_MECHANIC,
      },
      { repository: repo, adminAuth, generateAuditId: () => AUDIT_ID },
    );

    expect(onboardSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        provisionedUserId: null,
        email: 'existing.operator@example.ca',
        role: UserRole.HUNTER_MECHANIC,
      }),
    );
    expect(result.createdUser).toBe(false);
  });

  it('HTTP handlers GET /api/admin/users, POST /api/admin/users, PATCH /api/admin/users/[id] return expected payloads and statuses', async () => {
    const repo = makeAdminRepo();
    const session = makeSession({ aal: 'aal2' });
    const adminAuth: SupabaseAdminAuthPort = {
      provisionOrInviteUserByEmail: async () => ({
        kind: 'created',
        userId: TARGET_USER_ID,
      }),
      deleteProvisionedUser: async () => undefined,
    };

    const getRes = await handleAdminUsersGet(
      new Request('http://localhost/api/admin/users'),
      { resolveSession: async () => session, repository: repo },
    );
    expect(getRes.status).toBe(200);
    const getBody = (await getRes.json()) as { members: unknown[] };
    expect(getBody.members).toHaveLength(1);

    const postRes = await handleAdminUsersPost(
      new Request('http://localhost/api/admin/users', {
        method: 'POST',
        body: JSON.stringify({
          email: 'newtech@brockville.ca',
          fullName: 'New Tech',
          role: UserRole.NURSERY_CULTIVATION_TECH,
        }),
      }),
      { resolveSession: async () => session, repository: repo, adminAuth },
    );
    expect(postRes.status).toBe(201);

    const patchRoleRes = await handleAdminUserMembershipPatch(
      new Request(`http://localhost/api/admin/users/${MEMBERSHIP_ID}`, {
        method: 'PATCH',
        body: JSON.stringify({
          action: 'update_role',
          role: UserRole.CANNABIS_QAP_COMPLIANCE,
        }),
      }),
      MEMBERSHIP_ID,
      { resolveSession: async () => session, repository: repo },
    );
    expect(patchRoleRes.status).toBe(200);

    const patchRevokeRes = await handleAdminUserMembershipPatch(
      new Request(`http://localhost/api/admin/users/${MEMBERSHIP_ID}`, {
        method: 'PATCH',
        body: JSON.stringify({
          action: 'deactivate',
          reason: 'Offboarded',
        }),
      }),
      MEMBERSHIP_ID,
      { resolveSession: async () => session, repository: repo },
    );
    expect(patchRevokeRes.status).toBe(200);
    const revokeBody = (await patchRevokeRes.json()) as {
      result: { membership: { isActive: boolean; revocationReason: string } };
    };
    expect(revokeBody.result.membership.isActive).toBe(false);
    expect(revokeBody.result.membership.revocationReason).toBe('Offboarded');

    const patchReactivateRes = await handleAdminUserMembershipPatch(
      new Request(`http://localhost/api/admin/users/${MEMBERSHIP_ID}`, {
        method: 'PATCH',
        body: JSON.stringify({ action: 'reactivate' }),
      }),
      MEMBERSHIP_ID,
      { resolveSession: async () => session, repository: repo },
    );
    expect(patchReactivateRes.status).toBe(200);
  });

  it('rejects null or non-object JSON payloads on POST /api/admin/users with 400 INVALID_AUTH_INPUT', async () => {
    const session = makeSession();
    const repo = makeAdminRepo();
    const adminAuth: SupabaseAdminAuthPort = {
      provisionOrInviteUserByEmail: async () => ({
        kind: 'created',
        userId: TARGET_USER_ID,
      }),
      deleteProvisionedUser: async () => undefined,
    };

    for (const payload of ['null', '[]', '"text"']) {
      const res = await handleAdminUsersPost(
        new Request('http://localhost/api/admin/users', {
          method: 'POST',
          body: payload,
        }),
        { resolveSession: async () => session, repository: repo, adminAuth },
      );
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe('INVALID_AUTH_INPUT');
    }
  });
});
