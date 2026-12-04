import { z } from 'zod';
import { DomainRuleError } from '@/core/domain';
import { SafetyEnvelopeValidator } from '@/core/domain/facility';
import { TenantContextError } from '@/infrastructure/db/tenant-transaction';
import { AuthError } from '@/modules/shared-ops/auth/auth.contracts';
import {
  authenticateEdgeTokenRequest,
  EdgeTokenAuthError,
  type AuthenticateEdgeTokenDeps,
  type AuthenticatedEdgeContext,
} from './edge-token-auth';
import {
  createProductionFacilityOsRepository,
  FacilityOsError,
  type FacilityOsIngestionStore,
  type IngestEdgeAlertResult,
  type IngestEdgeRollupResult,
} from './facility-os.repository';

const SECURITY_HEADERS = {
  'Cache-Control': 'private, no-store, max-age=0',
  'X-Content-Type-Options': 'nosniff',
} as const;

const safeIntField = (name: string, minValue = Number.MIN_SAFE_INTEGER) =>
  z
    .number({
      required_error: `${name} is required.`,
      invalid_type_error: `${name} must be an integer.`,
    })
    .int(`${name} must be an integer without fractional decimals.`)
    .min(minValue, `${name} must be at least ${minValue}.`)
    .max(Number.MAX_SAFE_INTEGER, `${name} exceeds safe integer bounds.`);

const isoDateTimeField = (name: string) =>
  z
    .string({
      required_error: `${name} is required.`,
      invalid_type_error: `${name} must be an ISO-8601 timestamp string.`,
    })
    .trim()
    .min(1, `${name} must not be empty.`)
    .refine((val) => !Number.isNaN(Date.parse(val)), {
      message: `${name} must be a valid ISO-8601 timestamp.`,
    })
    .transform((val) => new Date(val));

export const EdgeAlertWebhookPayloadSchema = z
  .object({
    alertRuleId: z.string().uuid('alertRuleId must be a valid UUID.'),
    deviceId: z.string().uuid('deviceId must be a valid UUID.'),
    storageLocationId: z
      .string()
      .uuid('storageLocationId must be a valid UUID.'),
    idempotencyKey: z.string().trim().min(1).max(255).optional(),
    triggeredAt: isoDateTimeField('triggeredAt'),
    peakValueMilli: safeIntField('peakValueMilli'),
    notes: z.string().trim().max(2000).nullable().optional(),
  })
  .strict();

export const EdgeRollupWebhookPayloadSchema = z
  .object({
    storageLocationId: z
      .string()
      .uuid('storageLocationId must be a valid UUID.'),
    cannabisLotId: z
      .string()
      .uuid('cannabisLotId must be a valid UUID.')
      .nullable()
      .optional(),
    blueprintVersionId: z
      .string()
      .uuid('blueprintVersionId must be a valid UUID.')
      .nullable()
      .optional(),
    idempotencyKey: z.string().trim().min(1).max(255).nullable().optional(),
    periodStart: isoDateTimeField('periodStart'),
    periodEnd: isoDateTimeField('periodEnd'),
    avgTempMilliC: safeIntField('avgTempMilliC'),
    maxLightsOffRhMilliPct: safeIntField('maxLightsOffRhMilliPct')
      .nullable()
      .optional(),
    avgLeafVpdMilliKpa: safeIntField('avgLeafVpdMilliKpa'),
    avgCo2Ppm: safeIntField('avgCo2Ppm').nullable().optional(),
    excursionCount: safeIntField('excursionCount', 0).optional().default(0),
    totalWhConsumed: safeIntField('totalWhConsumed', 0).nullable().optional(),
  })
  .strict();

function resolveAlertIdempotencyKey(
  bodyKey: string | undefined,
  headerKey: string | null | undefined,
): string {
  const normalizedHeader =
    typeof headerKey === 'string' ? headerKey.trim() : '';
  const normalizedBody = typeof bodyKey === 'string' ? bodyKey.trim() : '';

  if (
    headerKey !== null &&
    headerKey !== undefined &&
    normalizedHeader.length === 0
  ) {
    throw new FacilityOsError(
      'FACILITY_VALIDATION_ERROR',
      'Header "Idempotency-Key" must not be blank when provided.',
    );
  }
  if (normalizedHeader && normalizedBody && normalizedHeader !== normalizedBody) {
    throw new FacilityOsError(
      'FACILITY_VALIDATION_ERROR',
      'Body idempotencyKey must match Idempotency-Key header when both are provided.',
    );
  }
  const effective = normalizedHeader || normalizedBody;
  if (!effective) {
    throw new FacilityOsError(
      'FACILITY_VALIDATION_ERROR',
      'idempotencyKey is required in request body or Idempotency-Key header.',
    );
  }
  if (effective.length > 255) {
    throw new FacilityOsError(
      'FACILITY_VALIDATION_ERROR',
      'idempotencyKey must not exceed 255 characters.',
    );
  }
  return effective;
}

function resolveOptionalRollupIdempotencyKey(
  bodyKey: string | null | undefined,
  headerKey: string | null | undefined,
): string | null {
  if (
    headerKey !== null &&
    headerKey !== undefined &&
    headerKey.trim().length === 0
  ) {
    throw new FacilityOsError(
      'FACILITY_VALIDATION_ERROR',
      'Header "Idempotency-Key" must not be blank when provided.',
    );
  }
  const normalizedHeader =
    typeof headerKey === 'string' ? headerKey.trim() : null;
  const normalizedBody = typeof bodyKey === 'string' ? bodyKey.trim() : null;

  if (normalizedHeader && normalizedBody && normalizedHeader !== normalizedBody) {
    throw new FacilityOsError(
      'FACILITY_VALIDATION_ERROR',
      'Body idempotencyKey must match Idempotency-Key header when both are provided.',
    );
  }
  const effective = normalizedHeader ?? normalizedBody ?? null;
  if (effective !== null && effective.length > 255) {
    throw new FacilityOsError(
      'FACILITY_VALIDATION_ERROR',
      'idempotencyKey must not exceed 255 characters.',
    );
  }
  return effective;
}

/**
 * Orchestrates validated, idempotent Phase 1 Facility OS edge webhook ingestion.
 */
export class IngestEdgeWebhookUseCase {
  private readonly store: FacilityOsIngestionStore;

  public constructor(store?: FacilityOsIngestionStore) {
    this.store = store ?? createProductionFacilityOsRepository();
  }

  public async ingestAlert(
    edgeAuth: AuthenticatedEdgeContext,
    rawPayload: unknown,
    headerIdempotencyKey?: string | null,
  ): Promise<IngestEdgeAlertResult> {
    const parsed = EdgeAlertWebhookPayloadSchema.safeParse(rawPayload);
    if (!parsed.success) {
      throw new FacilityOsError(
        'FACILITY_VALIDATION_ERROR',
        parsed.error.issues[0]?.message ?? 'Invalid edge alert payload.',
        { issues: parsed.error.issues },
      );
    }

    const idempotencyKey = resolveAlertIdempotencyKey(
      parsed.data.idempotencyKey,
      headerIdempotencyKey,
    );

    return this.store.ingestEdgeAlertIncident(edgeAuth, {
      alertRuleId: parsed.data.alertRuleId.toLowerCase(),
      deviceId: parsed.data.deviceId.toLowerCase(),
      storageLocationId: parsed.data.storageLocationId.toLowerCase(),
      idempotencyKey,
      triggeredAt: parsed.data.triggeredAt,
      peakValueMilli: parsed.data.peakValueMilli,
      notes: parsed.data.notes ?? null,
    });
  }

  public async ingestRollup(
    edgeAuth: AuthenticatedEdgeContext,
    rawPayload: unknown,
    headerIdempotencyKey?: string | null,
  ): Promise<IngestEdgeRollupResult> {
    const parsed = EdgeRollupWebhookPayloadSchema.safeParse(rawPayload);
    if (!parsed.success) {
      throw new FacilityOsError(
        'FACILITY_VALIDATION_ERROR',
        parsed.error.issues[0]?.message ?? 'Invalid edge rollup payload.',
        { issues: parsed.error.issues },
      );
    }

    const idempotencyKey = resolveOptionalRollupIdempotencyKey(
      parsed.data.idempotencyKey,
      headerIdempotencyKey,
    );

    const command = {
      storageLocationId: parsed.data.storageLocationId.toLowerCase(),
      cannabisLotId: parsed.data.cannabisLotId
        ? parsed.data.cannabisLotId.toLowerCase()
        : null,
      blueprintVersionId: parsed.data.blueprintVersionId
        ? parsed.data.blueprintVersionId.toLowerCase()
        : null,
      idempotencyKey,
      periodStart: parsed.data.periodStart,
      periodEnd: parsed.data.periodEnd,
      avgTempMilliC: parsed.data.avgTempMilliC,
      maxLightsOffRhMilliPct: parsed.data.maxLightsOffRhMilliPct ?? null,
      avgLeafVpdMilliKpa: parsed.data.avgLeafVpdMilliKpa,
      avgCo2Ppm: parsed.data.avgCo2Ppm ?? null,
      excursionCount: parsed.data.excursionCount,
      totalWhConsumed: parsed.data.totalWhConsumed ?? null,
    };

    SafetyEnvelopeValidator.validateRollupMetrics({
      periodStart: command.periodStart,
      periodEnd: command.periodEnd,
      avgTempMilliC: command.avgTempMilliC,
      maxLightsOffRhMilliPct: command.maxLightsOffRhMilliPct,
      avgLeafVpdMilliKpa: command.avgLeafVpdMilliKpa,
      avgCo2Ppm: command.avgCo2Ppm,
      excursionCount: command.excursionCount,
      totalWhConsumed: command.totalWhConsumed,
    });

    return this.store.ingestEdgeTelemetryRollup(edgeAuth, command);
  }
}

export interface EdgeRouteHandlerDeps {
  readonly authenticateEdge?: (
    request: Request,
  ) => Promise<AuthenticatedEdgeContext>;
  readonly authDeps?: AuthenticateEdgeTokenDeps;
  readonly useCase?: Pick<
    IngestEdgeWebhookUseCase,
    'ingestAlert' | 'ingestRollup'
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
  details?: Readonly<Record<string, unknown>>,
): Response {
  return jsonResponse(status, {
    error: {
      code,
      message,
      ...(details ? { details } : {}),
    },
  });
}

function handleEdgeError(error: unknown): Response {
  if (error instanceof AuthError) {
    return jsonErrorResponse(error.status, error.code, error.message);
  }
  if (error instanceof EdgeTokenAuthError) {
    return jsonErrorResponse(error.status, error.code, error.message);
  }
  if (
    error instanceof TenantContextError &&
    error.code === 'TENANT_CONTEXT_UNAUTHORIZED'
  ) {
    return jsonErrorResponse(
      403,
      'EDGE_TOKEN_MEMBERSHIP_INACTIVE',
      'Edge gateway service membership is inactive, revoked, or unauthorized.',
    );
  }
  if (error instanceof DomainRuleError) {
    return jsonErrorResponse(
      error.status,
      error.code,
      error.message,
      error.details,
    );
  }
  if (error instanceof FacilityOsError) {
    return jsonErrorResponse(
      error.status,
      error.code,
      error.message,
      error.details,
    );
  }
  return jsonErrorResponse(
    500,
    'INTERNAL_SERVER_ERROR',
    'Unexpected error processing Facility OS edge webhook.',
  );
}

async function parseJsonRequestBody(request: Request): Promise<unknown> {
  const rawContentType = request.headers.get('content-type') ?? '';
  const mimeType = rawContentType.split(';')[0]?.trim().toLowerCase();
  if (mimeType && mimeType !== 'application/json') {
    throw new FacilityOsError(
      'FACILITY_VALIDATION_ERROR',
      'Edge webhook requires Content-Type: application/json.',
    );
  }
  let parsed: unknown;
  try {
    parsed = await request.json();
  } catch {
    throw new FacilityOsError(
      'FACILITY_VALIDATION_ERROR',
      'Malformed JSON request body.',
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new FacilityOsError(
      'FACILITY_VALIDATION_ERROR',
      'JSON request body must be an object.',
    );
  }
  return parsed;
}

async function executeEdgeWebhookPost<T extends { readonly created: boolean }>(
  request: Request,
  deps: EdgeRouteHandlerDeps,
  action: (
    useCase: Pick<IngestEdgeWebhookUseCase, 'ingestAlert' | 'ingestRollup'>,
    edgeAuth: AuthenticatedEdgeContext,
    body: unknown,
    headerKey: string | null,
  ) => Promise<T>,
): Promise<Response> {
  try {
    const authenticate =
      deps.authenticateEdge ??
      ((req) => authenticateEdgeTokenRequest(req, deps.authDeps));
    const edgeAuth = await authenticate(request);
    const body = await parseJsonRequestBody(request);
    const headerKey = request.headers.get('idempotency-key');
    const useCase = deps.useCase ?? new IngestEdgeWebhookUseCase();
    const result = await action(useCase, edgeAuth, body, headerKey);
    return jsonResponse(result.created ? 201 : 200, result);
  } catch (error) {
    return handleEdgeError(error);
  }
}

export async function handleEdgeAlertsPost(
  request: Request,
  deps: EdgeRouteHandlerDeps = {},
): Promise<Response> {
  return executeEdgeWebhookPost(
    request,
    deps,
    (useCase, edgeAuth, body, headerKey) =>
      useCase.ingestAlert(edgeAuth, body, headerKey),
  );
}

export async function handleEdgeRollupsPost(
  request: Request,
  deps: EdgeRouteHandlerDeps = {},
): Promise<Response> {
  return executeEdgeWebhookPost(
    request,
    deps,
    (useCase, edgeAuth, body, headerKey) =>
      useCase.ingestRollup(edgeAuth, body, headerKey),
  );
}
