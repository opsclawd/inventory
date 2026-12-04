import { DomainRuleError } from '@/core/domain';
import {
  type AuthSessionContext,
  AuthError,
  resolveAuthSessionContext,
} from '@/modules/shared-ops/auth';
import { isValidUuid } from '@/modules/shared-ops/auth/auth.contracts';
import { StorageError } from '@/modules/shared-ops/storage';
import {
  ALLOWED_COMPLIANCE_EVIDENCE_MIME_TYPES,
  ComplianceReportingError,
  getCurrentUtcReportingPeriod,
  MAX_COMPLIANCE_EVIDENCE_BYTES,
  MAX_COMPLIANCE_MULTIPART_METADATA_BYTES,
  REPORTING_PERIOD_REGEX,
} from './compliance-reporting.contracts';
import {
  createCtlsAndB300Service,
  createLabCoaAndReleaseUseCase,
} from './compliance-reporting.repository';
import { type CtlsAndB300Service } from './ctls-and-b300.service';
import { type LabCoaAndReleaseUseCase } from './lab-coa-and-release.use-case';

const SECURITY_HEADERS = {
  'Cache-Control': 'private, no-store, max-age=0',
  'X-Content-Type-Options': 'nosniff',
} as const;

export interface CannabisCtlsRouteDeps {
  readonly resolveSession?: (options?: {
    isMutationContext?: boolean;
  }) => Promise<AuthSessionContext>;
  readonly service?: Pick<
    CtlsAndB300Service,
    'getMonthlyPreview' | 'exportCtlsMonthlyReport' | 'exportCraB300MonthlyReport'
  >;
}

export interface CannabisCoaRouteDeps {
  readonly resolveSession?: (options?: {
    isMutationContext?: boolean;
  }) => Promise<AuthSessionContext>;
  readonly useCase?: Pick<
    LabCoaAndReleaseUseCase,
    | 'getComplianceLotsOverview'
    | 'uploadComplianceDocument'
    | 'createEvidencePresignedUrl'
    | 'recordLabCoa'
    | 'updateRegulatoryMetadata'
    | 'setComplianceHold'
    | 'releaseLot'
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

function csvResponse(params: {
  readonly csvContent: string;
  readonly fileName: string;
  readonly auditLogId: string;
  readonly amendmentSequence: number;
  readonly csvSha256Hash: string;
  readonly replayed: boolean;
}): Response {
  return new Response(params.csvContent, {
    status: 200,
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${params.fileName}"`,
      'X-Filing-Audit-Log-Id': params.auditLogId,
      'X-Filing-Amendment-Sequence': String(params.amendmentSequence),
      'X-Filing-Csv-Sha256': params.csvSha256Hash,
      'X-Filing-Replayed': params.replayed ? 'true' : 'false',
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

function handleErrorResponse(error: unknown): Response {
  if (error instanceof AuthError) {
    return jsonErrorResponse(error.status, error.code, error.message);
  }
  if (error instanceof StorageError) {
    return jsonErrorResponse(error.status, error.code, error.message);
  }
  if (error instanceof DomainRuleError) {
    return jsonErrorResponse(
      error.status,
      error.code,
      error.message,
      error.details,
    );
  }
  if (error instanceof ComplianceReportingError) {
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
    'Unexpected error processing cannabis compliance reporting request.',
  );
}

function requireIdempotencyHeader(request: Request): string {
  const headerKey = request.headers.get('idempotency-key');
  if (!headerKey || !isValidUuid(headerKey.trim())) {
    throw new ComplianceReportingError(
      'INVALID_COMPLIANCE_INPUT',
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
      throw new ComplianceReportingError(
        'INVALID_COMPLIANCE_INPUT',
        'Body idempotencyKey must match Idempotency-Key header when provided.',
      );
    }
  }
}

async function parseJsonObjectBody(
  request: Request,
  endpointLabel: string,
): Promise<Record<string, unknown>> {
  const rawContentType = request.headers.get('content-type') ?? '';
  const mimeType = rawContentType.split(';')[0]?.trim().toLowerCase();
  if (mimeType !== 'application/json') {
    throw new ComplianceReportingError(
      'INVALID_COMPLIANCE_INPUT',
      `${endpointLabel} requires Content-Type: application/json.`,
    );
  }

  let parsedJson: unknown;
  try {
    parsedJson = await request.json();
  } catch {
    throw new ComplianceReportingError(
      'INVALID_COMPLIANCE_INPUT',
      'Malformed JSON request body.',
    );
  }

  if (
    !parsedJson ||
    typeof parsedJson !== 'object' ||
    Array.isArray(parsedJson)
  ) {
    throw new ComplianceReportingError(
      'INVALID_COMPLIANCE_INPUT',
      `${endpointLabel} request body must be a JSON object.`,
    );
  }

  return parsedJson as Record<string, unknown>;
}

function assertAllowedQueryParams(
  url: URL,
  allowedParams: ReadonlySet<string>,
): void {
  for (const key of url.searchParams.keys()) {
    if (!allowedParams.has(key)) {
      throw new ComplianceReportingError(
        'INVALID_COMPLIANCE_INPUT',
        `Unknown query parameter: "${key}".`,
      );
    }
    if (url.searchParams.getAll(key).length > 1) {
      throw new ComplianceReportingError(
        'INVALID_COMPLIANCE_INPUT',
        `Duplicate query parameter: "${key}".`,
      );
    }
  }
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
    throw new ComplianceReportingError(
      'INVALID_COMPLIANCE_INPUT',
      'Multipart "metadata" field must be a single JSON string when provided.',
    );
  }
  const rawMeta = metaEntries[0];
  if (
    Buffer.byteLength(rawMeta, 'utf8') > MAX_COMPLIANCE_MULTIPART_METADATA_BYTES
  ) {
    throw new ComplianceReportingError(
      'PAYLOAD_TOO_LARGE',
      `Multipart metadata exceeds ${MAX_COMPLIANCE_MULTIPART_METADATA_BYTES} bytes.`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawMeta);
  } catch {
    throw new ComplianceReportingError(
      'INVALID_COMPLIANCE_INPUT',
      'Multipart "metadata" field must contain valid JSON.',
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ComplianceReportingError(
      'INVALID_COMPLIANCE_INPUT',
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
    throw new ComplianceReportingError(
      'INVALID_COMPLIANCE_INPUT',
      'Uploaded compliance document must not be empty.',
    );
  }
  if (file.size > maxBytes) {
    throw new ComplianceReportingError(
      'PAYLOAD_TOO_LARGE',
      `Uploaded compliance document exceeds maximum size of ${maxBytes} bytes.`,
    );
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.byteLength <= 0) {
    throw new ComplianceReportingError(
      'INVALID_COMPLIANCE_INPUT',
      'Uploaded compliance document must not be empty.',
    );
  }
  if (bytes.byteLength > maxBytes) {
    throw new ComplianceReportingError(
      'PAYLOAD_TOO_LARGE',
      `Uploaded compliance document exceeds maximum size of ${maxBytes} bytes.`,
    );
  }
  return bytes;
}

// ============================================================================
// FR-CAN-04: /api/cannabis/compliance/ctls Route Handlers
// ============================================================================

const ALLOWED_CTLS_GET_PARAMS = new Set(['period']);

export async function handleCannabisCtlsGet(
  request: Request,
  deps: CannabisCtlsRouteDeps = {},
): Promise<Response> {
  try {
    const resolveSession =
      deps.resolveSession ?? ((opts) => resolveAuthSessionContext(opts));
    const session = await resolveSession({ isMutationContext: false });

    const url = new URL(request.url);
    assertAllowedQueryParams(url, ALLOWED_CTLS_GET_PARAMS);

    const rawPeriod = url.searchParams.get('period');
    const reportingPeriod =
      rawPeriod !== null ? rawPeriod.trim() : getCurrentUtcReportingPeriod();
    if (!REPORTING_PERIOD_REGEX.test(reportingPeriod)) {
      throw new ComplianceReportingError(
        'INVALID_COMPLIANCE_INPUT',
        'Query parameter "period" must be formatted as YYYY-MM.',
      );
    }

    const service = deps.service ?? createCtlsAndB300Service();
    const preview = await service.getMonthlyPreview(session, {
      reportingPeriod,
    });
    return jsonResponse(200, preview);
  } catch (error) {
    return handleErrorResponse(error);
  }
}

export async function handleCannabisCtlsPost(
  request: Request,
  deps: CannabisCtlsRouteDeps = {},
): Promise<Response> {
  try {
    const resolveSession =
      deps.resolveSession ?? ((opts) => resolveAuthSessionContext(opts));
    const session = await resolveSession({ isMutationContext: true });

    const normalizedHeaderKey = requireIdempotencyHeader(request);
    const bodyRecord = await parseJsonObjectBody(
      request,
      'POST /api/cannabis/compliance/ctls',
    );
    assertHeaderBodyIdempotencyMatch(bodyRecord, normalizedHeaderKey);

    const action = bodyRecord.action;
    const service = deps.service ?? createCtlsAndB300Service();

    if (action === 'export-ctls') {
      const result = await service.exportCtlsMonthlyReport(session, {
        ...bodyRecord,
        idempotencyKey: normalizedHeaderKey,
      });
      if (result.format === 'csv') {
        return csvResponse({
          csvContent: result.csvContent,
          fileName: result.fileName,
          auditLogId: result.filingReceipt.auditLogId,
          amendmentSequence: result.filingReceipt.amendmentSequence,
          csvSha256Hash: result.filingReceipt.csvSha256Hash,
          replayed: result.replayed,
        });
      }
      return jsonResponse(result.replayed ? 200 : 201, result);
    }

    if (action === 'export-b300') {
      const result = await service.exportCraB300MonthlyReport(session, {
        ...bodyRecord,
        idempotencyKey: normalizedHeaderKey,
      });
      if (result.format === 'csv') {
        return csvResponse({
          csvContent: result.csvContent,
          fileName: result.fileName,
          auditLogId: result.filingReceipt.auditLogId,
          amendmentSequence: result.filingReceipt.amendmentSequence,
          csvSha256Hash: result.filingReceipt.csvSha256Hash,
          replayed: result.replayed,
        });
      }
      return jsonResponse(result.replayed ? 200 : 201, result);
    }

    throw new ComplianceReportingError(
      'INVALID_COMPLIANCE_INPUT',
      `Unsupported POST action "${String(action)}". Expected "export-ctls" or "export-b300".`,
    );
  } catch (error) {
    return handleErrorResponse(error);
  }
}

// ============================================================================
// FR-CAN-04: /api/cannabis/compliance/coa Route Handlers
// ============================================================================

const ALLOWED_COA_GET_PARAMS = new Set([
  'view',
  'lotId',
  'documentType',
  'coaRecordId',
  'ttlSeconds',
]);

export async function handleCannabisCoaGet(
  request: Request,
  deps: CannabisCoaRouteDeps = {},
): Promise<Response> {
  try {
    const resolveSession =
      deps.resolveSession ?? ((opts) => resolveAuthSessionContext(opts));
    const session = await resolveSession({ isMutationContext: false });

    const url = new URL(request.url);
    assertAllowedQueryParams(url, ALLOWED_COA_GET_PARAMS);

    const view = url.searchParams.get('view') ?? 'overview';
    const useCase = deps.useCase ?? createLabCoaAndReleaseUseCase();

    if (view === 'overview') {
      for (const extra of ['lotId', 'documentType', 'coaRecordId', 'ttlSeconds']) {
        if (url.searchParams.has(extra)) {
          throw new ComplianceReportingError(
            'INVALID_COMPLIANCE_INPUT',
            `Query parameter "${extra}" is only valid with view=presign.`,
          );
        }
      }
      const overview = await useCase.getComplianceLotsOverview(session);
      return jsonResponse(200, overview);
    }

    if (view === 'presign') {
      const lotId = url.searchParams.get('lotId')?.trim() ?? '';
      if (!isValidUuid(lotId)) {
        throw new ComplianceReportingError(
          'INVALID_COMPLIANCE_INPUT',
          'Query parameter "lotId" must be a valid UUID.',
        );
      }
      const documentType = url.searchParams.get('documentType')?.trim() ?? '';
      if (documentType !== 'coa' && documentType !== 'pcp') {
        throw new ComplianceReportingError(
          'INVALID_COMPLIANCE_INPUT',
          'Query parameter "documentType" must be "coa" or "pcp".',
        );
      }
      const rawCoaRecordId = url.searchParams.get('coaRecordId');
      let coaRecordId: string | null = null;
      if (rawCoaRecordId !== null) {
        const trimmed = rawCoaRecordId.trim();
        if (!isValidUuid(trimmed)) {
          throw new ComplianceReportingError(
            'INVALID_COMPLIANCE_INPUT',
            'Query parameter "coaRecordId" must be a valid UUID.',
          );
        }
        coaRecordId = trimmed.toLowerCase();
      }
      const rawTtl = url.searchParams.get('ttlSeconds');
      let ttlSeconds: number | undefined;
      if (rawTtl !== null) {
        if (!/^\d+$/.test(rawTtl.trim())) {
          throw new ComplianceReportingError(
            'INVALID_COMPLIANCE_INPUT',
            'Query parameter "ttlSeconds" must be an integer between 1 and 900.',
          );
        }
        ttlSeconds = Number.parseInt(rawTtl.trim(), 10);
      }

      const presigned = await useCase.createEvidencePresignedUrl(session, {
        lotId: lotId.toLowerCase(),
        documentType,
        coaRecordId,
        ttlSeconds,
      });
      return jsonResponse(200, presigned);
    }

    throw new ComplianceReportingError(
      'INVALID_COMPLIANCE_INPUT',
      `Unsupported view "${view}". Expected "overview" or "presign".`,
    );
  } catch (error) {
    return handleErrorResponse(error);
  }
}

export async function handleCannabisCoaPost(
  request: Request,
  deps: CannabisCoaRouteDeps = {},
): Promise<Response> {
  try {
    const resolveSession =
      deps.resolveSession ?? ((opts) => resolveAuthSessionContext(opts));
    const session = await resolveSession({ isMutationContext: true });

    const normalizedHeaderKey = requireIdempotencyHeader(request);
    const useCase = deps.useCase ?? createLabCoaAndReleaseUseCase();

    const rawContentType = request.headers.get('content-type') ?? '';
    const mimeType = rawContentType.split(';')[0]?.trim().toLowerCase();

    if (mimeType === 'multipart/form-data') {
      const contentLengthHeader = request.headers.get('content-length');
      if (contentLengthHeader !== null) {
        const declaredBytes = Number(contentLengthHeader);
        if (
          Number.isFinite(declaredBytes) &&
          declaredBytes >
            MAX_COMPLIANCE_EVIDENCE_BYTES +
              MAX_COMPLIANCE_MULTIPART_METADATA_BYTES
        ) {
          throw new ComplianceReportingError(
            'PAYLOAD_TOO_LARGE',
            `Multipart request exceeds maximum size of ${MAX_COMPLIANCE_EVIDENCE_BYTES} bytes.`,
          );
        }
      }

      let formData: FormData;
      try {
        formData = await request.formData();
      } catch {
        throw new ComplianceReportingError(
          'INVALID_COMPLIANCE_INPUT',
          'Malformed multipart/form-data request body.',
        );
      }

      const allowedKeys = new Set(['metadata', 'file', 'documentType']);
      for (const key of formData.keys()) {
        if (!allowedKeys.has(key)) {
          throw new ComplianceReportingError(
            'INVALID_COMPLIANCE_INPUT',
            `Unexpected multipart field "${key}".`,
          );
        }
      }

      const metadata = await parseOptionalMultipartMetadata(formData);
      if (metadata) {
        assertHeaderBodyIdempotencyMatch(metadata, normalizedHeaderKey);
        if (
          metadata.action !== undefined &&
          metadata.action !== 'upload-document'
        ) {
          throw new ComplianceReportingError(
            'INVALID_COMPLIANCE_INPUT',
            'Multipart POST /api/cannabis/compliance/coa only supports action="upload-document".',
          );
        }
      }

      const docTypeField = formData.get('documentType');
      const rawDocType =
        (typeof metadata?.documentType === 'string'
          ? metadata.documentType
          : typeof docTypeField === 'string'
            ? docTypeField
            : 'coa'
        )
          .trim()
          .toLowerCase();

      if (rawDocType !== 'coa' && rawDocType !== 'pcp') {
        throw new ComplianceReportingError(
          'INVALID_COMPLIANCE_INPUT',
          'documentType must be "coa" or "pcp".',
        );
      }

      const fileEntries = formData.getAll('file');
      if (fileEntries.length !== 1 || !isFileEntry(fileEntries[0]!)) {
        throw new ComplianceReportingError(
          'INVALID_COMPLIANCE_INPUT',
          'Multipart upload requires exactly one file entry under "file".',
        );
      }

      const file = fileEntries[0]!;
      const fileMime = file.type.split(';')[0]?.trim().toLowerCase() ?? '';
      if (!ALLOWED_COMPLIANCE_EVIDENCE_MIME_TYPES.has(fileMime)) {
        throw new ComplianceReportingError(
          'INVALID_COMPLIANCE_INPUT',
          'Compliance document must be application/pdf, image/jpeg, image/png, or image/webp.',
        );
      }

      const bytes = await readBoundedFileBytes(
        file,
        MAX_COMPLIANCE_EVIDENCE_BYTES,
      );
      const uploaded = await useCase.uploadComplianceDocument(session, {
        documentType: rawDocType,
        bytes,
        contentType: fileMime,
        auditContext: { correlationId: normalizedHeaderKey },
      });
      return jsonResponse(201, uploaded);
    }

    if (mimeType === 'application/json') {
      const bodyRecord = await parseJsonObjectBody(
        request,
        'POST /api/cannabis/compliance/coa',
      );
      assertHeaderBodyIdempotencyMatch(bodyRecord, normalizedHeaderKey);

      if (
        bodyRecord.action !== undefined &&
        bodyRecord.action !== 'record-coa'
      ) {
        throw new ComplianceReportingError(
          'INVALID_COMPLIANCE_INPUT',
          `Unsupported POST action "${String(bodyRecord.action)}". Expected "record-coa".`,
        );
      }

      const result = await useCase.recordLabCoa(session, {
        ...bodyRecord,
        action: 'record-coa',
        idempotencyKey: normalizedHeaderKey,
      });
      return jsonResponse(result.replayed ? 200 : 201, result);
    }

    throw new ComplianceReportingError(
      'INVALID_COMPLIANCE_INPUT',
      'POST /api/cannabis/compliance/coa requires Content-Type: application/json or multipart/form-data.',
    );
  } catch (error) {
    return handleErrorResponse(error);
  }
}

export async function handleCannabisCoaPatch(
  request: Request,
  deps: CannabisCoaRouteDeps = {},
): Promise<Response> {
  try {
    const resolveSession =
      deps.resolveSession ?? ((opts) => resolveAuthSessionContext(opts));
    const session = await resolveSession({ isMutationContext: true });

    const normalizedHeaderKey = requireIdempotencyHeader(request);
    const bodyRecord = await parseJsonObjectBody(
      request,
      'PATCH /api/cannabis/compliance/coa',
    );
    assertHeaderBodyIdempotencyMatch(bodyRecord, normalizedHeaderKey);

    const action = bodyRecord.action;
    const useCase = deps.useCase ?? createLabCoaAndReleaseUseCase();

    if (action === 'update-regulatory-metadata') {
      const result = await useCase.updateRegulatoryMetadata(session, {
        ...bodyRecord,
        idempotencyKey: normalizedHeaderKey,
      });
      return jsonResponse(200, result);
    }

    if (action === 'set-compliance-hold') {
      const result = await useCase.setComplianceHold(session, {
        ...bodyRecord,
        idempotencyKey: normalizedHeaderKey,
      });
      return jsonResponse(200, result);
    }

    if (action === 'release-lot') {
      const result = await useCase.releaseLot(session, {
        ...bodyRecord,
        idempotencyKey: normalizedHeaderKey,
      });
      return jsonResponse(200, result);
    }

    throw new ComplianceReportingError(
      'INVALID_COMPLIANCE_INPUT',
      `Unsupported PATCH action "${String(action)}". Expected "update-regulatory-metadata", "set-compliance-hold", or "release-lot".`,
    );
  } catch (error) {
    return handleErrorResponse(error);
  }
}
