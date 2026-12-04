import { DomainRuleError } from '@/core/domain';
import {
  assertCapability,
  type AuthSessionContext,
  AuthError,
  resolveAuthSessionContext,
} from '@/modules/shared-ops/auth';
import { isValidUuid } from '@/modules/shared-ops/auth/auth.contracts';
import { LocationCustodyError } from '@/modules/shared-ops/locations-qr/location-zoning.service';
import { StorageError } from '@/modules/shared-ops/storage';
import {
  assertDestructionReadCapability,
  type DestructionUseCase,
} from './destruction.use-case';
import {
  ALLOWED_DESTRUCTION_EVIDENCE_MIME_TYPES,
  type CreateProductionRunCommand,
  type FinalizeProductionRunCommand,
  MAX_DESTRUCTION_EVIDENCE_BYTES,
  MAX_DESTRUCTION_MULTIPART_METADATA_BYTES,
  ProductionAndDestructionError,
  type RecordCompensatingCorrectionCommand,
  type RecordDestructionCommand,
  type RecordHarvestIntakeCommand,
  type RemoveRunInputCommand,
  type RemoveRunOutputCommand,
  type StartProductionRunCommand,
  type UpsertRunInputCommand,
  type UpsertRunOutputCommand,
  type VoidProductionRunCommand,
} from './production-and-destruction.contracts';
import {
  createDestructionUseCase,
  createProductionRunUseCase,
} from './production-and-destruction.repository';
import {
  assertProductionRunReadCapability,
  type ProductionRunUseCase,
} from './production-run.use-case';

const SECURITY_HEADERS = {
  'Cache-Control': 'private, no-store, max-age=0',
  'X-Content-Type-Options': 'nosniff',
} as const;

export interface CannabisProductionRouteDeps {
  readonly resolveSession?: (options?: {
    isMutationContext?: boolean;
  }) => Promise<AuthSessionContext>;
  readonly useCase?: Pick<
    ProductionRunUseCase,
    | 'getOverview'
    | 'recordHarvestIntake'
    | 'createProductionRun'
    | 'startProductionRun'
    | 'addOrUpdateRunInput'
    | 'removeRunInput'
    | 'addOrUpdateRunOutput'
    | 'removeRunOutput'
    | 'voidProductionRun'
    | 'finalizeProductionRun'
    | 'recordCompensatingCorrection'
  >;
}

export interface CannabisDestructionRouteDeps {
  readonly resolveSession?: (options?: {
    isMutationContext?: boolean;
  }) => Promise<AuthSessionContext>;
  readonly useCase?: Pick<
    DestructionUseCase,
    'getOverview' | 'uploadDestructionEvidence' | 'recordDestruction'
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
  if (error instanceof StorageError) {
    return jsonErrorResponse(error.status, error.code, error.message);
  }
  if (error instanceof DomainRuleError) {
    return jsonErrorResponse(error.status, error.code, error.message);
  }
  if (error instanceof ProductionAndDestructionError) {
    return jsonErrorResponse(error.status, error.code, error.message);
  }
  return jsonErrorResponse(
    500,
    'INTERNAL_SERVER_ERROR',
    'Unexpected error processing cannabis production/destruction request.',
  );
}

function requireIdempotencyHeader(
  request: Request,
  errorCode: 'INVALID_PRODUCTION_INPUT' | 'INVALID_DESTRUCTION_INPUT',
): string {
  const headerKey = request.headers.get('idempotency-key');
  if (!headerKey || !isValidUuid(headerKey.trim())) {
    throw new ProductionAndDestructionError(
      errorCode,
      'Header "Idempotency-Key" must be a valid UUID string.',
    );
  }
  return headerKey.trim().toLowerCase();
}

function assertHeaderBodyIdempotencyMatch(
  bodyRecord: Record<string, unknown>,
  normalizedHeaderKey: string,
  errorCode: 'INVALID_PRODUCTION_INPUT' | 'INVALID_DESTRUCTION_INPUT',
): void {
  if (bodyRecord.idempotencyKey !== undefined) {
    if (
      typeof bodyRecord.idempotencyKey !== 'string' ||
      bodyRecord.idempotencyKey.trim().toLowerCase() !== normalizedHeaderKey
    ) {
      throw new ProductionAndDestructionError(
        errorCode,
        'Body idempotencyKey must match Idempotency-Key header when provided.',
      );
    }
  }
}

async function parseJsonObjectBody(
  request: Request,
  endpointLabel: string,
  errorCode: 'INVALID_PRODUCTION_INPUT' | 'INVALID_DESTRUCTION_INPUT',
): Promise<Record<string, unknown>> {
  const rawContentType = request.headers.get('content-type') ?? '';
  const mimeType = rawContentType.split(';')[0]?.trim().toLowerCase();
  if (mimeType !== 'application/json') {
    throw new ProductionAndDestructionError(
      errorCode,
      `${endpointLabel} requires Content-Type: application/json.`,
    );
  }

  let parsedJson: unknown;
  try {
    parsedJson = await request.json();
  } catch {
    throw new ProductionAndDestructionError(
      errorCode,
      'Malformed JSON request body.',
    );
  }

  if (
    !parsedJson ||
    typeof parsedJson !== 'object' ||
    Array.isArray(parsedJson)
  ) {
    throw new ProductionAndDestructionError(
      errorCode,
      `${endpointLabel} request body must be a JSON object.`,
    );
  }

  return parsedJson as Record<string, unknown>;
}

function isFileEntry(value: FormDataEntryValue): value is File {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as File).arrayBuffer === 'function' &&
    typeof (value as File).size === 'number'
  );
}

async function parseOptionalMultipartMetadata(
  formData: FormData,
): Promise<Record<string, unknown> | null> {
  const metaEntries = formData.getAll('metadata');
  if (metaEntries.length === 0) {
    return null;
  }
  if (metaEntries.length !== 1 || typeof metaEntries[0] !== 'string') {
    throw new ProductionAndDestructionError(
      'INVALID_DESTRUCTION_INPUT',
      'Multipart "metadata" field must be a single JSON string when provided.',
    );
  }
  const rawMeta = metaEntries[0];
  if (
    Buffer.byteLength(rawMeta, 'utf8') >
    MAX_DESTRUCTION_MULTIPART_METADATA_BYTES
  ) {
    throw new ProductionAndDestructionError(
      'PAYLOAD_TOO_LARGE',
      `Multipart metadata exceeds ${MAX_DESTRUCTION_MULTIPART_METADATA_BYTES} bytes.`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawMeta);
  } catch {
    throw new ProductionAndDestructionError(
      'INVALID_DESTRUCTION_INPUT',
      'Multipart "metadata" field must contain valid JSON.',
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ProductionAndDestructionError(
      'INVALID_DESTRUCTION_INPUT',
      'Multipart "metadata" JSON must be an object.',
    );
  }
  return parsed as Record<string, unknown>;
}

async function readBoundedFileBytes(
  file: File,
  maxBytes: number,
): Promise<Uint8Array> {
  if (file.size <= 0) {
    throw new ProductionAndDestructionError(
      'INVALID_DESTRUCTION_INPUT',
      'Destruction evidence file must not be empty.',
    );
  }
  if (file.size > maxBytes) {
    throw new ProductionAndDestructionError(
      'PAYLOAD_TOO_LARGE',
      `Destruction evidence file exceeds maximum size of ${maxBytes} bytes.`,
    );
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.byteLength <= 0) {
    throw new ProductionAndDestructionError(
      'INVALID_DESTRUCTION_INPUT',
      'Destruction evidence file must not be empty.',
    );
  }
  if (bytes.byteLength > maxBytes) {
    throw new ProductionAndDestructionError(
      'PAYLOAD_TOO_LARGE',
      `Destruction evidence file exceeds maximum size of ${maxBytes} bytes.`,
    );
  }
  return bytes;
}

// ============================================================================
// FR-CAN-02: /api/cannabis/production Route Handlers
// ============================================================================

const ALLOWED_PRODUCTION_GET_PARAMS = new Set(['calendarYear']);

export async function handleCannabisProductionGet(
  request: Request,
  deps: CannabisProductionRouteDeps = {},
): Promise<Response> {
  try {
    const resolveSession =
      deps.resolveSession ?? ((opts) => resolveAuthSessionContext(opts));
    const session = await resolveSession({ isMutationContext: false });
    assertProductionRunReadCapability(session);

    const url = new URL(request.url);
    for (const key of url.searchParams.keys()) {
      if (!ALLOWED_PRODUCTION_GET_PARAMS.has(key)) {
        throw new ProductionAndDestructionError(
          'INVALID_PRODUCTION_INPUT',
          `Unknown query parameter: "${key}".`,
        );
      }
      if (url.searchParams.getAll(key).length > 1) {
        throw new ProductionAndDestructionError(
          'INVALID_PRODUCTION_INPUT',
          `Duplicate query parameter: "${key}".`,
        );
      }
    }

    let calendarYear: number | undefined;
    const rawYear = url.searchParams.get('calendarYear');
    if (rawYear !== null) {
      if (!/^\d{4}$/.test(rawYear.trim())) {
        throw new ProductionAndDestructionError(
          'INVALID_PRODUCTION_INPUT',
          'Query parameter "calendarYear" must be a 4-digit integer year.',
        );
      }
      calendarYear = Number.parseInt(rawYear.trim(), 10);
    }

    const useCase = deps.useCase ?? createProductionRunUseCase();
    const overview = await useCase.getOverview(session, { calendarYear });
    return jsonResponse(200, overview);
  } catch (error) {
    return handleErrorResponse(error);
  }
}

export async function handleCannabisProductionPost(
  request: Request,
  deps: CannabisProductionRouteDeps = {},
): Promise<Response> {
  try {
    const resolveSession =
      deps.resolveSession ?? ((opts) => resolveAuthSessionContext(opts));
    const session = await resolveSession({ isMutationContext: true });

    const normalizedHeaderKey = requireIdempotencyHeader(
      request,
      'INVALID_PRODUCTION_INPUT',
    );
    const bodyRecord = await parseJsonObjectBody(
      request,
      'POST /api/cannabis/production',
      'INVALID_PRODUCTION_INPUT',
    );
    assertHeaderBodyIdempotencyMatch(
      bodyRecord,
      normalizedHeaderKey,
      'INVALID_PRODUCTION_INPUT',
    );

    const action = bodyRecord.action;
    const useCase = deps.useCase ?? createProductionRunUseCase();

    if (action === 'record-harvest-intake') {
      const result = await useCase.recordHarvestIntake(session, {
        ...bodyRecord,
        idempotencyKey: normalizedHeaderKey,
      } as unknown as RecordHarvestIntakeCommand);
      return jsonResponse(result.replayed ? 200 : 201, result);
    }

    if (action === 'create-run') {
      const result = await useCase.createProductionRun(session, {
        ...bodyRecord,
        idempotencyKey: normalizedHeaderKey,
      } as unknown as CreateProductionRunCommand);
      return jsonResponse(result.replayed ? 200 : 201, result);
    }

    if (action === 'record-compensating-correction') {
      const result = await useCase.recordCompensatingCorrection(session, {
        ...bodyRecord,
        idempotencyKey: normalizedHeaderKey,
      } as unknown as RecordCompensatingCorrectionCommand);
      return jsonResponse(result.replayed ? 200 : 201, result);
    }

    throw new ProductionAndDestructionError(
      'INVALID_PRODUCTION_INPUT',
      `Unsupported POST action "${String(action)}". Expected "record-harvest-intake", "create-run", or "record-compensating-correction".`,
    );
  } catch (error) {
    return handleErrorResponse(error);
  }
}

export async function handleCannabisProductionPatch(
  request: Request,
  deps: CannabisProductionRouteDeps = {},
): Promise<Response> {
  try {
    const resolveSession =
      deps.resolveSession ?? ((opts) => resolveAuthSessionContext(opts));
    const session = await resolveSession({ isMutationContext: true });

    const normalizedHeaderKey = requireIdempotencyHeader(
      request,
      'INVALID_PRODUCTION_INPUT',
    );
    const bodyRecord = await parseJsonObjectBody(
      request,
      'PATCH /api/cannabis/production',
      'INVALID_PRODUCTION_INPUT',
    );
    assertHeaderBodyIdempotencyMatch(
      bodyRecord,
      normalizedHeaderKey,
      'INVALID_PRODUCTION_INPUT',
    );

    const action = bodyRecord.action;
    const useCase = deps.useCase ?? createProductionRunUseCase();

    if (action === 'start-run') {
      const result = await useCase.startProductionRun(session, {
        ...bodyRecord,
        idempotencyKey: normalizedHeaderKey,
      } as unknown as StartProductionRunCommand);
      return jsonResponse(200, result);
    }

    if (action === 'upsert-input') {
      const result = await useCase.addOrUpdateRunInput(session, {
        ...bodyRecord,
        idempotencyKey: normalizedHeaderKey,
      } as unknown as UpsertRunInputCommand);
      return jsonResponse(200, result);
    }

    if (action === 'remove-input') {
      const result = await useCase.removeRunInput(session, {
        ...bodyRecord,
        idempotencyKey: normalizedHeaderKey,
      } as unknown as RemoveRunInputCommand);
      return jsonResponse(200, result);
    }

    if (action === 'upsert-output') {
      const result = await useCase.addOrUpdateRunOutput(session, {
        ...bodyRecord,
        idempotencyKey: normalizedHeaderKey,
      } as unknown as UpsertRunOutputCommand);
      return jsonResponse(200, result);
    }

    if (action === 'remove-output') {
      const result = await useCase.removeRunOutput(session, {
        ...bodyRecord,
        idempotencyKey: normalizedHeaderKey,
      } as unknown as RemoveRunOutputCommand);
      return jsonResponse(200, result);
    }

    if (action === 'void-run') {
      const result = await useCase.voidProductionRun(session, {
        ...bodyRecord,
        idempotencyKey: normalizedHeaderKey,
      } as unknown as VoidProductionRunCommand);
      return jsonResponse(200, result);
    }

    if (action === 'finalize-run') {
      const result = await useCase.finalizeProductionRun(session, {
        ...bodyRecord,
        idempotencyKey: normalizedHeaderKey,
      } as unknown as FinalizeProductionRunCommand);
      return jsonResponse(200, result);
    }

    throw new ProductionAndDestructionError(
      'INVALID_PRODUCTION_INPUT',
      `Unsupported PATCH action "${String(action)}".`,
    );
  } catch (error) {
    return handleErrorResponse(error);
  }
}

// ============================================================================
// FR-CAN-03: /api/cannabis/destruction Route Handlers
// ============================================================================

export async function handleCannabisDestructionGet(
  request: Request,
  deps: CannabisDestructionRouteDeps = {},
): Promise<Response> {
  try {
    const resolveSession =
      deps.resolveSession ?? ((opts) => resolveAuthSessionContext(opts));
    const session = await resolveSession({ isMutationContext: false });
    assertDestructionReadCapability(session);

    const url = new URL(request.url);
    const firstUnknown = [...url.searchParams.keys()][0];
    if (firstUnknown) {
      throw new ProductionAndDestructionError(
        'INVALID_DESTRUCTION_INPUT',
        `Unknown query parameter: "${firstUnknown}".`,
      );
    }

    const useCase = deps.useCase ?? createDestructionUseCase();
    const overview = await useCase.getOverview(session);
    return jsonResponse(200, overview);
  } catch (error) {
    return handleErrorResponse(error);
  }
}

export async function handleCannabisDestructionPost(
  request: Request,
  deps: CannabisDestructionRouteDeps = {},
): Promise<Response> {
  try {
    const resolveSession =
      deps.resolveSession ?? ((opts) => resolveAuthSessionContext(opts));
    const session = await resolveSession({ isMutationContext: true });
    assertCapability(session, 'FR-CAN-03');

    const normalizedHeaderKey = requireIdempotencyHeader(
      request,
      'INVALID_DESTRUCTION_INPUT',
    );
    const useCase = deps.useCase ?? createDestructionUseCase();

    const rawContentType = request.headers.get('content-type') ?? '';
    const mimeType = rawContentType.split(';')[0]?.trim().toLowerCase();

    if (mimeType === 'multipart/form-data') {
      const contentLengthHeader = request.headers.get('content-length');
      if (contentLengthHeader !== null) {
        const declaredBytes = Number(contentLengthHeader);
        if (
          Number.isFinite(declaredBytes) &&
          declaredBytes >
            MAX_DESTRUCTION_EVIDENCE_BYTES +
              MAX_DESTRUCTION_MULTIPART_METADATA_BYTES
        ) {
          throw new ProductionAndDestructionError(
            'PAYLOAD_TOO_LARGE',
            `Multipart request exceeds maximum size of ${MAX_DESTRUCTION_EVIDENCE_BYTES} bytes.`,
          );
        }
      }

      let formData: FormData;
      try {
        formData = await request.formData();
      } catch {
        throw new ProductionAndDestructionError(
          'INVALID_DESTRUCTION_INPUT',
          'Malformed multipart/form-data request body.',
        );
      }

      const allowedKeys = new Set(['metadata', 'file', 'evidence']);
      for (const key of formData.keys()) {
        if (!allowedKeys.has(key)) {
          throw new ProductionAndDestructionError(
            'INVALID_DESTRUCTION_INPUT',
            `Unexpected multipart field "${key}".`,
          );
        }
      }

      const metadata = await parseOptionalMultipartMetadata(formData);
      if (metadata) {
        assertHeaderBodyIdempotencyMatch(
          metadata,
          normalizedHeaderKey,
          'INVALID_DESTRUCTION_INPUT',
        );
        if (
          metadata.action !== undefined &&
          metadata.action !== 'upload-evidence'
        ) {
          throw new ProductionAndDestructionError(
            'INVALID_DESTRUCTION_INPUT',
            'Multipart POST /api/cannabis/destruction only supports action="upload-evidence".',
          );
        }
      }

      const fileEntries = [
        ...formData.getAll('file'),
        ...formData.getAll('evidence'),
      ];
      if (fileEntries.length !== 1 || !isFileEntry(fileEntries[0]!)) {
        throw new ProductionAndDestructionError(
          'INVALID_DESTRUCTION_INPUT',
          'Multipart upload requires exactly one file entry under "file" or "evidence".',
        );
      }

      const file = fileEntries[0]!;
      const fileMime = file.type.split(';')[0]?.trim().toLowerCase() ?? '';
      if (!ALLOWED_DESTRUCTION_EVIDENCE_MIME_TYPES.has(fileMime)) {
        throw new ProductionAndDestructionError(
          'INVALID_DESTRUCTION_INPUT',
          'Destruction evidence file must be image/jpeg, image/png, image/webp, or application/pdf.',
        );
      }

      const bytes = await readBoundedFileBytes(
        file,
        MAX_DESTRUCTION_EVIDENCE_BYTES,
      );
      const uploaded = await useCase.uploadDestructionEvidence(session, {
        evidence: bytes,
        contentType: fileMime,
        auditContext: { correlationId: normalizedHeaderKey },
      });
      return jsonResponse(201, uploaded);
    }

    if (mimeType === 'application/json') {
      const bodyRecord = await parseJsonObjectBody(
        request,
        'POST /api/cannabis/destruction',
        'INVALID_DESTRUCTION_INPUT',
      );
      assertHeaderBodyIdempotencyMatch(
        bodyRecord,
        normalizedHeaderKey,
        'INVALID_DESTRUCTION_INPUT',
      );

      if (
        bodyRecord.action !== undefined &&
        bodyRecord.action !== 'record-destruction'
      ) {
        throw new ProductionAndDestructionError(
          'INVALID_DESTRUCTION_INPUT',
          `Unsupported POST action "${String(bodyRecord.action)}". Expected "record-destruction".`,
        );
      }

      const result = await useCase.recordDestruction(session, {
        ...bodyRecord,
        idempotencyKey: normalizedHeaderKey,
      } as unknown as RecordDestructionCommand);
      return jsonResponse(result.replayed ? 200 : 201, result);
    }

    throw new ProductionAndDestructionError(
      'INVALID_DESTRUCTION_INPUT',
      'POST /api/cannabis/destruction requires Content-Type: application/json or multipart/form-data.',
    );
  } catch (error) {
    return handleErrorResponse(error);
  }
}
