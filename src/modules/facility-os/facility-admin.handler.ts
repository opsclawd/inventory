import { ZodError } from 'zod';
import { TenantContextError } from '@/infrastructure/db/tenant-transaction';
import {
  AuthError,
  type AuthSessionContext,
  resolveAuthSessionContext,
} from '@/modules/shared-ops/auth';
import { FacilityOsError } from './facility-os.repository';
import { createPrismaFacilityAdminRepository } from './facility-admin.repository';
import type { FacilityAdminRepository } from './facility-admin.contracts';
import {
  acknowledgeFacilityAlertIncident,
  listFacilityAlertIncidents,
  listFacilityEdgeTokens,
  mintFacilityEdgeToken,
  revokeFacilityEdgeToken,
  rotateFacilityEdgeToken,
} from './facility-admin.use-case';

export interface FacilityAdminRouteHandlerDeps {
  readonly resolveSession?: () => Promise<AuthSessionContext>;
  readonly repository?: FacilityAdminRepository;
}

const NO_STORE_HEADERS: Record<string, string> = {
  'Cache-Control': 'private, no-store, max-age=0',
  'X-Content-Type-Options': 'nosniff',
};

function jsonNoStore(body: unknown, status: number): Response {
  return Response.json(body, {
    status,
    headers: NO_STORE_HEADERS,
  });
}

async function parseOptionalJsonBody(request: Request): Promise<unknown> {
  const rawText = await request.text();
  if (rawText.trim().length === 0) {
    return {};
  }
  try {
    return JSON.parse(rawText);
  } catch {
    throw new FacilityOsError(
      'FACILITY_VALIDATION_ERROR',
      'Request body must be valid JSON.',
    );
  }
}

function mapFacilityAdminErrorResponse(error: unknown): Response {
  if (error instanceof AuthError) {
    return jsonNoStore(
      {
        error: {
          code: error.code,
          message: error.message,
        },
      },
      error.status,
    );
  }

  if (error instanceof FacilityOsError) {
    return jsonNoStore(
      {
        error: {
          code: error.code,
          message: error.message,
          ...(error.details ? { details: error.details } : {}),
        },
      },
      error.status,
    );
  }

  if (error instanceof TenantContextError) {
    return jsonNoStore(
      {
        error: {
          code: 'TENANT_CONTEXT_INVALID',
          message: error.message,
        },
      },
      403,
    );
  }

  if (error instanceof ZodError) {
    return jsonNoStore(
      {
        error: {
          code: 'FACILITY_VALIDATION_ERROR',
          message: error.issues
            .map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`)
            .join('; '),
        },
      },
      400,
    );
  }

  const msg = error instanceof Error ? error.message : String(error);
  if (msg.includes('MFA_ENROLLMENT_REQUIRED')) {
    return jsonNoStore(
      {
        error: {
          code: 'MFA_ENROLLMENT_REQUIRED',
          message: 'MFA enrollment is required to manage facility edge tokens.',
        },
      },
      403,
    );
  }
  if (msg.includes('CAPABILITY_FORBIDDEN')) {
    return jsonNoStore(
      {
        error: {
          code: 'CAPABILITY_FORBIDDEN',
          message: 'Insufficient role permissions for this operation.',
        },
      },
      403,
    );
  }
  if (msg.includes('MEMBERSHIP_REVOKED_OR_INACTIVE')) {
    return jsonNoStore(
      {
        error: {
          code: 'MEMBERSHIP_REVOKED_OR_INACTIVE',
          message: 'Active organization membership is required.',
        },
      },
      403,
    );
  }
  if (msg.includes('INVALID_EDGE_SERVICE_USER')) {
    return jsonNoStore(
      {
        error: {
          code: 'FACILITY_VALIDATION_ERROR',
          message:
            'Specified serviceUserId is not an active EDGE_GATEWAY member in this organization.',
        },
      },
      400,
    );
  }

  return jsonNoStore(
    {
      error: {
        code: 'FACILITY_INTERNAL_ERROR',
        message: 'Unexpected facility administration error.',
      },
    },
    500,
  );
}

export async function handleEdgeTokensGet(
  _request: Request,
  deps: FacilityAdminRouteHandlerDeps = {},
): Promise<Response> {
  try {
    const resolveSession = deps.resolveSession ?? resolveAuthSessionContext;
    const repository =
      deps.repository ?? createPrismaFacilityAdminRepository();
    const session = await resolveSession();
    const result = await listFacilityEdgeTokens(session, repository);
    return jsonNoStore(result, 200);
  } catch (error) {
    return mapFacilityAdminErrorResponse(error);
  }
}

export async function handleEdgeTokensPost(
  request: Request,
  deps: FacilityAdminRouteHandlerDeps = {},
): Promise<Response> {
  try {
    const resolveSession = deps.resolveSession ?? resolveAuthSessionContext;
    const repository =
      deps.repository ?? createPrismaFacilityAdminRepository();
    const session = await resolveSession();
    const body = await parseOptionalJsonBody(request);
    const result = await mintFacilityEdgeToken(session, repository, body);
    return jsonNoStore(result, 201);
  } catch (error) {
    return mapFacilityAdminErrorResponse(error);
  }
}

export async function handleEdgeTokenRotatePost(
  request: Request,
  tokenId: string,
  deps: FacilityAdminRouteHandlerDeps = {},
): Promise<Response> {
  try {
    const resolveSession = deps.resolveSession ?? resolveAuthSessionContext;
    const repository =
      deps.repository ?? createPrismaFacilityAdminRepository();
    const session = await resolveSession();
    const body = await parseOptionalJsonBody(request);
    const result = await rotateFacilityEdgeToken(
      session,
      repository,
      tokenId,
      body,
    );
    return jsonNoStore(result, 201);
  } catch (error) {
    return mapFacilityAdminErrorResponse(error);
  }
}

export async function handleEdgeTokenRevokePost(
  request: Request,
  tokenId: string,
  deps: FacilityAdminRouteHandlerDeps = {},
): Promise<Response> {
  try {
    const resolveSession = deps.resolveSession ?? resolveAuthSessionContext;
    const repository =
      deps.repository ?? createPrismaFacilityAdminRepository();
    const session = await resolveSession();
    const body = await parseOptionalJsonBody(request);
    const result = await revokeFacilityEdgeToken(
      session,
      repository,
      tokenId,
      body,
    );
    return jsonNoStore(result, 200);
  } catch (error) {
    return mapFacilityAdminErrorResponse(error);
  }
}

export async function handleAlertIncidentsGet(
  request: Request,
  deps: FacilityAdminRouteHandlerDeps = {},
): Promise<Response> {
  try {
    const resolveSession = deps.resolveSession ?? resolveAuthSessionContext;
    const repository =
      deps.repository ?? createPrismaFacilityAdminRepository();
    const session = await resolveSession();
    const url = new URL(request.url, 'https://facility.invalid');
    const statusParam = url.searchParams.get('status') ?? undefined;
    const limitParam = url.searchParams.get('limit') ?? undefined;
    const incidents = await listFacilityAlertIncidents(session, repository, {
      status: statusParam as
        | 'all'
        | 'unacknowledged'
        | 'acknowledged'
        | 'resolved'
        | undefined,
      limit: limitParam !== undefined ? Number(limitParam) : undefined,
    });
    return jsonNoStore({ incidents }, 200);
  } catch (error) {
    return mapFacilityAdminErrorResponse(error);
  }
}

export async function handleAlertIncidentAcknowledgePost(
  request: Request,
  incidentId: string,
  deps: FacilityAdminRouteHandlerDeps = {},
): Promise<Response> {
  try {
    const resolveSession = deps.resolveSession ?? resolveAuthSessionContext;
    const repository =
      deps.repository ?? createPrismaFacilityAdminRepository();
    const session = await resolveSession();
    const body = await parseOptionalJsonBody(request);
    const result = await acknowledgeFacilityAlertIncident(
      session,
      repository,
      incidentId,
      body,
    );
    return jsonNoStore(result, 200);
  } catch (error) {
    return mapFacilityAdminErrorResponse(error);
  }
}
