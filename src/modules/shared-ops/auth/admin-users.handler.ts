import { UserRole } from '@prisma/client';
import { z } from 'zod';
import { AuthError, type AuthSessionContext } from './auth.contracts';
import { resolveAuthSessionContext } from './auth-context';
import {
  type AdminUsersDeps,
  listOrganizationMembers,
  onboardOrganizationMemberByEmail,
  updateOrganizationMembershipRole,
} from './admin-users.use-case';
import {
  deactivateOrganizationMembership,
  reactivateOrganizationMembership,
} from './switch-workspace.use-case';

const NO_STORE_HEADERS = {
  'Cache-Control': 'private, no-store, max-age=0',
} as const;

export interface AdminUsersHandlerDeps extends AdminUsersDeps {
  readonly resolveSession?: () => Promise<AuthSessionContext>;
}

const PATCH_MEMBERSHIP_BODY_SCHEMA = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('update_role'),
    role: z.nativeEnum(UserRole),
  }),
  z.object({
    action: z.literal('deactivate'),
    reason: z.string().trim().min(1).max(500),
  }),
  z.object({
    action: z.literal('reactivate'),
  }),
]);

function authErrorResponse(error: AuthError): Response {
  return Response.json(
    { error: { code: error.code, message: error.message } },
    { status: error.status, headers: NO_STORE_HEADERS },
  );
}

function handleRouteError(error: unknown, fallbackMessage: string): Response {
  if (error instanceof AuthError) {
    return authErrorResponse(error);
  }
  return Response.json(
    { error: { code: 'INTERNAL_SERVER_ERROR', message: fallbackMessage } },
    { status: 500, headers: NO_STORE_HEADERS },
  );
}

export async function handleAdminUsersGet(
  _request: Request,
  deps: AdminUsersHandlerDeps = {},
): Promise<Response> {
  try {
    const session = deps.resolveSession
      ? await deps.resolveSession()
      : await resolveAuthSessionContext({ repository: deps.repository });
    const members = await listOrganizationMembers(session, deps);
    return Response.json(
      {
        organizationId: session.activeOrganizationId,
        organizationType: session.activeOrganizationType,
        members,
      },
      { status: 200, headers: NO_STORE_HEADERS },
    );
  } catch (error) {
    return handleRouteError(error, 'Failed to load organization members.');
  }
}

export async function handleAdminUsersPost(
  request: Request,
  deps: AdminUsersHandlerDeps = {},
): Promise<Response> {
  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return authErrorResponse(
      new AuthError('INVALID_AUTH_INPUT', 'Request body must be valid JSON.'),
    );
  }

  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return authErrorResponse(
      new AuthError(
        'INVALID_AUTH_INPUT',
        'Request body must be a JSON object.',
      ),
    );
  }

  try {
    const session = deps.resolveSession
      ? await deps.resolveSession()
      : await resolveAuthSessionContext({ repository: deps.repository });
    const body = rawBody as Record<string, unknown>;
    const member = await onboardOrganizationMemberByEmail(
      session,
      {
        email: typeof body.email === 'string' ? body.email : '',
        fullName: typeof body.fullName === 'string' ? body.fullName : '',
        role: body.role as UserRole,
      },
      deps,
    );
    return Response.json(
      { member },
      { status: 201, headers: NO_STORE_HEADERS },
    );
  } catch (error) {
    return handleRouteError(error, 'Failed to onboard organization member.');
  }
}

export async function handleAdminUserMembershipPatch(
  request: Request,
  membershipId: string,
  deps: AdminUsersHandlerDeps = {},
): Promise<Response> {
  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return authErrorResponse(
      new AuthError('INVALID_AUTH_INPUT', 'Request body must be valid JSON.'),
    );
  }

  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return authErrorResponse(
      new AuthError(
        'INVALID_AUTH_INPUT',
        'Request body must be a JSON object.',
      ),
    );
  }

  const parsed = PATCH_MEMBERSHIP_BODY_SCHEMA.safeParse(rawBody);
  if (!parsed.success) {
    return authErrorResponse(
      new AuthError(
        'INVALID_AUTH_INPUT',
        'Invalid membership administration action payload.',
      ),
    );
  }

  try {
    const session = deps.resolveSession
      ? await deps.resolveSession()
      : await resolveAuthSessionContext({ repository: deps.repository });

    if (parsed.data.action === 'update_role') {
      const result = await updateOrganizationMembershipRole(
        session,
        membershipId,
        parsed.data.role,
        deps,
      );
      return Response.json({ result }, { status: 200, headers: NO_STORE_HEADERS });
    }

    if (parsed.data.action === 'deactivate') {
      const result = await deactivateOrganizationMembership(
        session,
        membershipId,
        parsed.data.reason,
        deps,
      );
      return Response.json({ result }, { status: 200, headers: NO_STORE_HEADERS });
    }

    const result = await reactivateOrganizationMembership(
      session,
      membershipId,
      deps,
    );
    return Response.json({ result }, { status: 200, headers: NO_STORE_HEADERS });
  } catch (error) {
    return handleRouteError(
      error,
      'Failed to update organization membership.',
    );
  }
}
