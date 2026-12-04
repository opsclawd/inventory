import { DomainRuleError } from '@/core/domain';
import {
  GRID_PRESETS,
  type GridPreset,
  LabelTagError,
  PUNCH_STYLES,
  type PunchStyle,
} from '@/core/ports/label-tag.port';
import {
  assertCapability,
  AuthError,
  type AuthSessionContext,
  resolveAuthSessionContext,
} from '@/modules/shared-ops/auth';
import { isValidUuid } from '@/modules/shared-ops/auth/auth.contracts';
import { LocationCustodyError } from '@/modules/shared-ops/locations-qr/location-zoning.service';
import { PropagateClonesUseCase } from './propagate-clones.use-case';
import {
  type CreateStrainCommand,
  type MoveLotLocationCommand,
  type PropagateClonesCommand,
  PropagationError,
  type RegisterMotherCommand,
  type UpdateMotherPathogenStatusCommand,
} from './propagation.contracts';
import { createProductionPropagationUseCase } from './propagation.repository';

const ALLOWED_GET_PARAMS = new Set([
  'view',
  'lotId',
  'format',
  'gridPreset',
  'punchStyle',
  'dpi',
]);

const SECURITY_HEADERS = {
  'Cache-Control': 'private, no-store, max-age=0',
  'X-Content-Type-Options': 'nosniff',
} as const;

export interface CannabisPropagationRouteDeps {
  readonly resolveSession?: (options?: {
    isMutationContext?: boolean;
  }) => Promise<AuthSessionContext>;
  readonly useCase?: Pick<
    PropagateClonesUseCase,
    | 'getOverview'
    | 'generateLotLabel'
    | 'createStrain'
    | 'registerMother'
    | 'propagateClones'
    | 'updateMotherPathogenStatus'
    | 'moveLotLocation'
  >;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...SECURITY_HEADERS,
    },
  });
}

function jsonErrorResponse(
  status: number,
  code: string,
  message: string,
): Response {
  return jsonResponse(status, {
    error: {
      code,
      message,
    },
  });
}

function handleErrorResponse(error: unknown): Response {
  if (error instanceof AuthError) {
    return jsonErrorResponse(error.status, error.code, error.message);
  }
  if (error instanceof LocationCustodyError) {
    return jsonErrorResponse(error.status, error.code, error.message);
  }
  if (error instanceof DomainRuleError) {
    return jsonErrorResponse(error.status, error.code, error.message);
  }
  if (error instanceof LabelTagError) {
    return jsonErrorResponse(error.status, error.code, error.message);
  }
  if (error instanceof PropagationError) {
    return jsonErrorResponse(error.status, error.code, error.message);
  }
  return jsonErrorResponse(
    500,
    'INTERNAL_SERVER_ERROR',
    'Unexpected error processing cannabis propagation request.',
  );
}

function requireIdempotencyHeader(request: Request): string {
  const headerKey = request.headers.get('idempotency-key');
  if (!headerKey || !isValidUuid(headerKey.trim())) {
    throw new PropagationError(
      'INVALID_PROPAGATION_INPUT',
      'Header "Idempotency-Key" must be a valid UUID string.',
    );
  }
  return headerKey.trim().toLowerCase();
}

function assertHeaderBodyIdempotencyMatch(
  bodyRecord: Record<string, unknown>,
  normalizedHeaderKey: string,
): void {
  if (bodyRecord.idempotencyKey !== undefined) {
    if (
      typeof bodyRecord.idempotencyKey !== 'string' ||
      bodyRecord.idempotencyKey.trim().toLowerCase() !== normalizedHeaderKey
    ) {
      throw new PropagationError(
        'INVALID_PROPAGATION_INPUT',
        'Body idempotencyKey must match Idempotency-Key header when provided.',
      );
    }
  }
}

async function parseJsonObjectBody(
  request: Request,
  method: 'POST' | 'PATCH',
): Promise<Record<string, unknown>> {
  const rawContentType = request.headers.get('content-type') ?? '';
  const mimeType = rawContentType.split(';')[0]?.trim().toLowerCase();
  if (mimeType !== 'application/json') {
    throw new PropagationError(
      'INVALID_PROPAGATION_INPUT',
      `${method} /api/cannabis/propagation requires Content-Type: application/json.`,
    );
  }

  let parsedJson: unknown;
  try {
    parsedJson = await request.json();
  } catch {
    throw new PropagationError(
      'INVALID_PROPAGATION_INPUT',
      'Malformed JSON request body.',
    );
  }

  if (
    !parsedJson ||
    typeof parsedJson !== 'object' ||
    Array.isArray(parsedJson)
  ) {
    throw new PropagationError(
      'INVALID_PROPAGATION_INPUT',
      `${method} request body must be a JSON object.`,
    );
  }

  return parsedJson as Record<string, unknown>;
}

export async function handleCannabisPropagationGet(
  request: Request,
  deps: CannabisPropagationRouteDeps = {},
): Promise<Response> {
  try {
    const resolveSession =
      deps.resolveSession ?? ((opts) => resolveAuthSessionContext(opts));
    const session = await resolveSession({ isMutationContext: false });
    assertCapability(session, 'FR-CAN-01');

    const url = new URL(request.url);
    for (const key of url.searchParams.keys()) {
      if (!ALLOWED_GET_PARAMS.has(key)) {
        throw new PropagationError(
          'INVALID_PROPAGATION_INPUT',
          `Unknown query parameter: "${key}".`,
        );
      }
      if (url.searchParams.getAll(key).length > 1) {
        throw new PropagationError(
          'INVALID_PROPAGATION_INPUT',
          `Duplicate query parameter: "${key}".`,
        );
      }
    }

    const view = url.searchParams.get('view') ?? 'overview';
    const useCase = deps.useCase ?? createProductionPropagationUseCase();

    if (view === 'overview') {
      for (const param of ['lotId', 'format', 'gridPreset', 'punchStyle', 'dpi']) {
        if (url.searchParams.has(param)) {
          throw new PropagationError(
            'INVALID_PROPAGATION_INPUT',
            `Query parameter "${param}" is not supported with view=overview.`,
          );
        }
      }
      const overview = await useCase.getOverview(session);
      return jsonResponse(200, overview);
    }

    if (view === 'canopy') {
      for (const param of ['lotId', 'format', 'gridPreset', 'punchStyle', 'dpi']) {
        if (url.searchParams.has(param)) {
          throw new PropagationError(
            'INVALID_PROPAGATION_INPUT',
            `Query parameter "${param}" is not supported with view=canopy.`,
          );
        }
      }
      const overview = await useCase.getOverview(session);
      return jsonResponse(200, {
        organizationId: overview.organizationId,
        canopyMeter: overview.canopyMeter,
      });
    }

    if (view === 'label') {
      const lotId = url.searchParams.get('lotId');
      if (!lotId) {
        throw new PropagationError(
          'INVALID_PROPAGATION_INPUT',
          'Query parameter "lotId" is required with view=label.',
        );
      }
      const rawFormat = url.searchParams.get('format') ?? 'pdf';
      if (rawFormat !== 'pdf' && rawFormat !== 'svg' && rawFormat !== 'zpl') {
        throw new PropagationError(
          'INVALID_PROPAGATION_INPUT',
          `Unsupported label format "${rawFormat}". Expected pdf, svg, or zpl.`,
        );
      }

      const rawGridPreset = url.searchParams.get('gridPreset');
      const gridPreset =
        rawGridPreset !== null ? (rawGridPreset as GridPreset) : undefined;
      if (gridPreset !== undefined && !GRID_PRESETS.includes(gridPreset)) {
        throw new PropagationError(
          'INVALID_PROPAGATION_INPUT',
          `Unsupported gridPreset "${rawGridPreset}".`,
        );
      }

      const rawPunchStyle = url.searchParams.get('punchStyle');
      const punchStyle =
        rawPunchStyle !== null ? (rawPunchStyle as PunchStyle) : undefined;
      if (punchStyle !== undefined && !PUNCH_STYLES.includes(punchStyle)) {
        throw new PropagationError(
          'INVALID_PROPAGATION_INPUT',
          `Unsupported punchStyle "${rawPunchStyle}".`,
        );
      }

      const rawDpi = url.searchParams.get('dpi');
      let dpi: 203 | 300 | undefined;
      if (rawDpi !== null) {
        if (rawDpi === '203') {
          dpi = 203;
        } else if (rawDpi === '300') {
          dpi = 300;
        } else {
          throw new PropagationError(
            'INVALID_PROPAGATION_INPUT',
            'Query parameter "dpi" must be 203 or 300.',
          );
        }
      }

      const label = await useCase.generateLotLabel(session, {
        lotId,
        format: rawFormat,
        gridPreset,
        punchStyle,
        dpi,
      });

      const body: BodyInit =
        label.bodyBytes !== undefined
          ? Buffer.from(label.bodyBytes)
          : (label.bodyText ?? '');

      return new Response(body, {
        status: 200,
        headers: {
          'Content-Type': label.contentType,
          'Content-Disposition': `inline; filename="${label.filename}"`,
          ...SECURITY_HEADERS,
        },
      });
    }

    throw new PropagationError(
      'INVALID_PROPAGATION_INPUT',
      `Unsupported view parameter: "${view}". Expected overview, canopy, or label.`,
    );
  } catch (error) {
    return handleErrorResponse(error);
  }
}

export async function handleCannabisPropagationPost(
  request: Request,
  deps: CannabisPropagationRouteDeps = {},
): Promise<Response> {
  try {
    const resolveSession =
      deps.resolveSession ?? ((opts) => resolveAuthSessionContext(opts));
    const session = await resolveSession({ isMutationContext: true });
    assertCapability(session, 'FR-CAN-01');

    const normalizedHeaderKey = requireIdempotencyHeader(request);
    const bodyRecord = await parseJsonObjectBody(request, 'POST');
    assertHeaderBodyIdempotencyMatch(bodyRecord, normalizedHeaderKey);

    const action = bodyRecord.action;
    const useCase = deps.useCase ?? createProductionPropagationUseCase();

    if (action === 'create-strain') {
      const result = await useCase.createStrain(session, {
        ...bodyRecord,
        idempotencyKey: normalizedHeaderKey,
      } as unknown as CreateStrainCommand);
      return jsonResponse(result.replayed ? 200 : 201, result);
    }

    if (action === 'register-mother') {
      const result = await useCase.registerMother(session, {
        ...bodyRecord,
        idempotencyKey: normalizedHeaderKey,
      } as unknown as RegisterMotherCommand);
      return jsonResponse(result.replayed ? 200 : 201, result);
    }

    if (action === 'propagate-clones') {
      const result = await useCase.propagateClones(session, {
        ...bodyRecord,
        idempotencyKey: normalizedHeaderKey,
      } as unknown as PropagateClonesCommand);
      return jsonResponse(result.replayed ? 200 : 201, result);
    }

    throw new PropagationError(
      'INVALID_PROPAGATION_INPUT',
      `Unsupported POST action "${String(action)}". Expected "create-strain", "register-mother", or "propagate-clones".`,
    );
  } catch (error) {
    return handleErrorResponse(error);
  }
}

export async function handleCannabisPropagationPatch(
  request: Request,
  deps: CannabisPropagationRouteDeps = {},
): Promise<Response> {
  try {
    const resolveSession =
      deps.resolveSession ?? ((opts) => resolveAuthSessionContext(opts));
    const session = await resolveSession({ isMutationContext: true });
    assertCapability(session, 'FR-CAN-01');

    const normalizedHeaderKey = requireIdempotencyHeader(request);
    const bodyRecord = await parseJsonObjectBody(request, 'PATCH');
    assertHeaderBodyIdempotencyMatch(bodyRecord, normalizedHeaderKey);

    const action = bodyRecord.action;
    const useCase = deps.useCase ?? createProductionPropagationUseCase();

    if (action === 'update-pathogen-status') {
      const result = await useCase.updateMotherPathogenStatus(session, {
        ...bodyRecord,
        idempotencyKey: normalizedHeaderKey,
      } as unknown as UpdateMotherPathogenStatusCommand);
      return jsonResponse(200, result);
    }

    if (action === 'move-location') {
      const result = await useCase.moveLotLocation(session, {
        ...bodyRecord,
        idempotencyKey: normalizedHeaderKey,
      } as unknown as MoveLotLocationCommand);
      return jsonResponse(200, result);
    }

    throw new PropagationError(
      'INVALID_PROPAGATION_INPUT',
      `Unsupported PATCH action "${String(action)}". Expected "update-pathogen-status" or "move-location".`,
    );
  } catch (error) {
    return handleErrorResponse(error);
  }
}
