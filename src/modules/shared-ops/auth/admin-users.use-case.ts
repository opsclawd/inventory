import { randomUUID } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { UserRole } from '@prisma/client';
import { z } from 'zod';
import {
  assertValidUuid,
  type AuthClock,
  AuthError,
  type AuthRepository,
  type AuthSessionContext,
  type MembershipRoleUpdateResult,
  type OnboardUserResult,
  type OrganizationMemberSummary,
  type SupabaseAdminAuthPort,
} from './auth.contracts';
import {
  assertCapability,
  createPrismaAuthRepository,
  toTenantExecutionContext,
} from './auth-context';
import { resolveSupabasePublicEnv } from './auth-routes.handler';
import { isRoleAllowedInOrganizationType } from './rbac-matrix';

export interface AdminUsersDeps {
  readonly repository?: AuthRepository;
  readonly adminAuth?: SupabaseAdminAuthPort;
  readonly clock?: AuthClock;
  readonly generateAuditId?: () => string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

const DEFAULT_CLOCK: AuthClock = {
  now: () => new Date(),
};

const ONBOARD_USER_INPUT_SCHEMA = z.object({
  email: z.string().trim().email().max(320),
  fullName: z.string().trim().min(1).max(120),
  role: z.nativeEnum(UserRole),
});

function isAlreadyRegisteredSupabaseError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const errRecord = error as {
    code?: unknown;
    message?: unknown;
    status?: unknown;
  };
  const code =
    typeof errRecord.code === 'string' ? errRecord.code.toLowerCase() : '';
  const msg =
    typeof errRecord.message === 'string'
      ? errRecord.message.toLowerCase()
      : '';
  return (
    code === 'email_exists' ||
    code === 'user_already_exists' ||
    msg.includes('already been registered') ||
    msg.includes('already exists') ||
    msg.includes('already registered')
  );
}

/**
 * Server-only Supabase Admin Auth adapter using SUPABASE_SERVICE_ROLE_KEY.
 * Never lists users across organizations; only invites/provisions by exact email.
 */
export function createSupabaseAdminAuthPort(
  env: Readonly<Record<string, string | undefined>> = process.env,
): SupabaseAdminAuthPort {
  const { supabaseUrl } = resolveSupabasePublicEnv(env);
  const serviceRoleKey = env.SUPABASE_SERVICE_ROLE_KEY?.trim();

  if (!supabaseUrl || !serviceRoleKey) {
    throw new AuthError(
      'AUTH_CONFIGURATION_ERROR',
      'SUPABASE_SERVICE_ROLE_KEY and NEXT_PUBLIC_SUPABASE_URL are required for server-side user onboarding.',
    );
  }

  const adminClient = createClient(supabaseUrl, serviceRoleKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
  });

  return {
    async provisionOrInviteUserByEmail({ email, fullName }) {
      const { data, error } = await adminClient.auth.admin.inviteUserByEmail(
        email,
        {
          data: { full_name: fullName },
        },
      );

      if (error) {
        if (isAlreadyRegisteredSupabaseError(error)) {
          return { kind: 'already_exists', userId: null };
        }
        throw new AuthError(
          'USER_PROVISIONING_CONFLICT',
          'Unable to provision authentication account for the specified email.',
        );
      }

      const createdId = data?.user?.id?.toLowerCase() ?? null;
      if (!createdId) {
        throw new AuthError(
          'USER_PROVISIONING_CONFLICT',
          'Supabase Admin API did not return a user ID for the provisioned account.',
        );
      }

      return { kind: 'created', userId: createdId };
    },

    async deleteProvisionedUser(userId: string) {
      await adminClient.auth.admin.deleteUser(userId);
    },
  };
}

export async function listOrganizationMembers(
  session: AuthSessionContext,
  deps: AdminUsersDeps = {},
): Promise<readonly OrganizationMemberSummary[]> {
  assertCapability(session, 'AUTH-MEMBERSHIP:list');
  const repository = deps.repository ?? createPrismaAuthRepository();
  if (typeof repository.listOrganizationMembers !== 'function') {
    throw new AuthError(
      'AUTH_CONFIGURATION_ERROR',
      'AuthRepository does not implement listOrganizationMembers.',
    );
  }
  return repository.listOrganizationMembers(toTenantExecutionContext(session));
}

export async function updateOrganizationMembershipRole(
  session: AuthSessionContext,
  membershipId: string,
  nextRole: UserRole,
  deps: AdminUsersDeps = {},
): Promise<MembershipRoleUpdateResult> {
  assertCapability(session, 'AUTH-MEMBERSHIP:update-role');

  const normalizedMembershipId = assertValidUuid(
    membershipId,
    'membershipId',
    'INVALID_AUTH_INPUT',
  );

  if (!Object.values(UserRole).includes(nextRole)) {
    throw new AuthError(
      'INVALID_AUTH_INPUT',
      'Target role must be a valid UserRole.',
    );
  }

  if (nextRole === UserRole.EDGE_GATEWAY) {
    throw new AuthError(
      'CAPABILITY_FORBIDDEN',
      'EDGE_GATEWAY cannot be assigned via user role administration.',
    );
  }

  if (!isRoleAllowedInOrganizationType(nextRole, session.activeOrganizationType)) {
    throw new AuthError(
      'CAPABILITY_FORBIDDEN',
      `Role ${nextRole} is not allowed in organization type ${session.activeOrganizationType}.`,
    );
  }

  const repository = deps.repository ?? createPrismaAuthRepository();
  if (typeof repository.updateOrganizationMembershipRole !== 'function') {
    throw new AuthError(
      'AUTH_CONFIGURATION_ERROR',
      'AuthRepository does not implement updateOrganizationMembershipRole.',
    );
  }

  const clock = deps.clock ?? DEFAULT_CLOCK;
  const auditId = (deps.generateAuditId ?? randomUUID)();

  return repository.updateOrganizationMembershipRole({
    actorContext: toTenantExecutionContext(session),
    membershipId: normalizedMembershipId,
    nextRole,
    occurredAt: clock.now(),
    auditId,
  });
}

export async function onboardOrganizationMemberByEmail(
  session: AuthSessionContext,
  rawInput: {
    readonly email: string;
    readonly fullName: string;
    readonly role: UserRole;
  },
  deps: AdminUsersDeps = {},
): Promise<OnboardUserResult> {
  assertCapability(session, 'AUTH-MEMBERSHIP:onboard');

  const parsed = ONBOARD_USER_INPUT_SCHEMA.safeParse(rawInput);
  if (!parsed.success) {
    throw new AuthError(
      'INVALID_AUTH_INPUT',
      'Valid exact email, full name, and role are required.',
    );
  }

  const email = parsed.data.email.toLowerCase();
  const fullName = parsed.data.fullName;
  const role = parsed.data.role;

  if (role === UserRole.EDGE_GATEWAY) {
    throw new AuthError(
      'CAPABILITY_FORBIDDEN',
      'EDGE_GATEWAY service accounts cannot be onboarded via user admin.',
    );
  }

  if (!isRoleAllowedInOrganizationType(role, session.activeOrganizationType)) {
    throw new AuthError(
      'CAPABILITY_FORBIDDEN',
      `Role ${role} is not allowed in organization type ${session.activeOrganizationType}.`,
    );
  }

  const repository = deps.repository ?? createPrismaAuthRepository();
  if (typeof repository.onboardOrganizationMember !== 'function') {
    throw new AuthError(
      'AUTH_CONFIGURATION_ERROR',
      'AuthRepository does not implement onboardOrganizationMember.',
    );
  }

  const adminAuth =
    deps.adminAuth ?? createSupabaseAdminAuthPort(deps.env ?? process.env);
  const clock = deps.clock ?? DEFAULT_CLOCK;
  const auditId = (deps.generateAuditId ?? randomUUID)();

  const provisioned = await adminAuth.provisionOrInviteUserByEmail({
    email,
    fullName,
  });

  try {
    return await repository.onboardOrganizationMember({
      actorContext: toTenantExecutionContext(session),
      provisionedUserId: provisioned.userId,
      email,
      fullName,
      role,
      occurredAt: clock.now(),
      auditId,
    });
  } catch (error) {
    if (provisioned.kind === 'created' && provisioned.userId) {
      try {
        await adminAuth.deleteProvisionedUser(provisioned.userId);
      } catch {
        // Best-effort orphan cleanup; preserve original domain/DB error.
      }
    }
    throw error;
  }
}
