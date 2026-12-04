import { createHash } from 'node:crypto';
import type {
  CannabisDestructionStream,
  CannabisLotStage,
  CannabisPathogenStatus,
  CannabisTrackingUnit,
  CanonicalCannabisEventType,
  UserRole,
} from '@prisma/client';
import { z } from 'zod';
import { DomainRuleError } from '@/core/domain';
import {
  CANNABIS_DESTRUCTION_STREAMS,
  CANNABIS_RELEASE_PRODUCT_CLASSES,
  type CannabisReleaseProductClass,
  type CraB300InventoryEventInput,
  type CraB300MonthlyReturnResult,
  type CraB300ScheduleBalances,
  CTLS_REPORTING_CLASSES,
  type CtlsClassQuantity,
  type CtlsInventoryEventInput,
  type CtlsMonthlyReconciliationResult,
  type CtlsReportingClass,
  formatTenthGramsAsKg,
  type LabCoaAssessment,
  mapLotStageToReleaseProductClass,
  type ProductReleaseGateResult,
} from '@/core/domain/cannabis';
import type { TenantExecutionContext } from '@/infrastructure/db/tenant-transaction';
import {
  mapCannabisLotStageToCtlsCategory,
  resolveImmutableLotCtlsCategory,
} from '@/modules/cannabis-compliance/production-and-destruction/production-and-destruction.contracts';
import {
  formatBpsToPercentString,
  formatCadMinorToDollars,
  formatTenthGramsAsGrams,
  getCurrentUtcReportingPeriod,
} from './compliance-reporting.formatters';
import { isValidUuid } from '@/modules/shared-ops/auth/auth.contracts';

export const COMPLIANCE_REPORTING_RECEIPT_SCHEMA_VERSION = 1 as const;

/**
 * Fixed RFC-4122 namespace UUID exclusively for Issue #25 (FR-CAN-04)
 * command receipts stored in `shared.AuditLog.id`.
 */
export const ISSUE25_COMMAND_RECEIPT_NAMESPACE =
  '25c9e3d2-8a4b-4f1d-9c2e-3f5a7b9d1e2f' as const;

export const MAX_COMPLIANCE_EVIDENCE_BYTES = 10 * 1024 * 1024;
export const MAX_COMPLIANCE_MULTIPART_METADATA_BYTES = 32 * 1024;
export const MIN_PRESIGNED_TTL_SECONDS = 1;
export const MAX_PRESIGNED_TTL_SECONDS = 900;
export const DEFAULT_PRESIGNED_TTL_SECONDS = 900;

export const ALLOWED_COMPLIANCE_EVIDENCE_MIME_TYPES: ReadonlySet<string> =
  new Set([
    'application/pdf',
    'image/jpeg',
    'image/png',
    'image/webp',
  ]);

export const COMPLIANCE_REPORTING_AUDIT_ACTIONS = {
  CTLS_EXPORTED: 'CTLS_MONTHLY_REPORT_EXPORTED',
  CRA_B300_EXPORTED: 'CRA_B300_MONTHLY_REPORT_EXPORTED',
  LAB_COA_RECORDED: 'CANNABIS_LAB_COA_RECORDED',
  REGULATORY_METADATA_UPDATED: 'CANNABIS_LOT_REGULATORY_METADATA_UPDATED',
  COMPLIANCE_HOLD_UPDATED: 'CANNABIS_LOT_COMPLIANCE_HOLD_UPDATED',
  QAP_LOT_RELEASED: 'CANNABIS_LOT_QAP_RELEASED',
} as const;

export type ComplianceReportingCommandAction =
  | 'export-ctls'
  | 'export-b300'
  | 'record-coa'
  | 'update-regulatory-metadata'
  | 'set-compliance-hold'
  | 'release-lot';

export type ComplianceReportingErrorCode =
  | 'INVALID_COMPLIANCE_INPUT'
  | 'ENTITY_NOT_FOUND'
  | 'EVIDENCE_DOCUMENT_NOT_FOUND'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'LOT_ALREADY_RELEASED'
  | 'BACKDATED_COA_ON_RELEASED_LOT'
  | 'CONCURRENCY_CONFLICT'
  | 'REPORTING_PERIOD_ALREADY_EXPORTED'
  | 'SUBSEQUENT_PERIOD_ALREADY_EXPORTED'
  | 'PAYLOAD_TOO_LARGE'
  | 'PRODUCT_CLASS_REQUIRED'
  | 'PRODUCT_CLASS_MISMATCH'
  | 'PRIOR_REPORTING_PERIOD_UNFILED'
  | 'CTLS_PRIOR_PERIOD_LEDGER_TAMPERED'
  | 'COMPLIANCE_INTEGRITY_ERROR';

export type ComplianceReportingErrorStatus =
  | 400
  | 404
  | 409
  | 413
  | 422
  | 500;

const ERROR_STATUS_BY_CODE: Readonly<
  Record<ComplianceReportingErrorCode, ComplianceReportingErrorStatus>
> = {
  INVALID_COMPLIANCE_INPUT: 400,
  ENTITY_NOT_FOUND: 404,
  EVIDENCE_DOCUMENT_NOT_FOUND: 404,
  IDEMPOTENCY_KEY_REUSED: 409,
  LOT_ALREADY_RELEASED: 409,
  BACKDATED_COA_ON_RELEASED_LOT: 409,
  CONCURRENCY_CONFLICT: 409,
  REPORTING_PERIOD_ALREADY_EXPORTED: 409,
  SUBSEQUENT_PERIOD_ALREADY_EXPORTED: 409,
  PAYLOAD_TOO_LARGE: 413,
  PRODUCT_CLASS_REQUIRED: 422,
  PRODUCT_CLASS_MISMATCH: 422,
  PRIOR_REPORTING_PERIOD_UNFILED: 422,
  CTLS_PRIOR_PERIOD_LEDGER_TAMPERED: 422,
  COMPLIANCE_INTEGRITY_ERROR: 500,
};

/**
 * Typed fail-closed application error for FR-CAN-04 Health Canada CTLS,
 * CRA Form B300, private R2 Lab CoA/PCP, and QAP product-release workflows.
 */
export class ComplianceReportingError extends Error {
  public readonly code: ComplianceReportingErrorCode;
  public readonly status: ComplianceReportingErrorStatus;
  public readonly details?: Readonly<Record<string, unknown>>;

  public constructor(
    code: ComplianceReportingErrorCode,
    message: string,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = 'ComplianceReportingError';
    this.code = code;
    this.status = ERROR_STATUS_BY_CODE[code];
    this.details = details;
  }
}

export const REPORTING_PERIOD_REGEX = /^\d{4}-(0[1-9]|1[0-2])$/;

export type ExactBigIntInput = bigint | number | string;

export function parseExactBigInt(value: unknown, fieldName: string): bigint {
  if (typeof value === 'bigint') {
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || !Number.isSafeInteger(value)) {
      throw new DomainRuleError(
        'INVALID_BIGINT_MASS',
        `${fieldName} must be an exact integer (not a float or unsafe integer).`,
        { fieldName, value },
      );
    }
    return BigInt(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^-?\d+$/.test(trimmed)) {
      throw new DomainRuleError(
        'INVALID_BIGINT_MASS',
        `${fieldName} must be an exact integer string (got "${value}").`,
        { fieldName, value },
      );
    }
    return BigInt(trimmed);
  }
  throw new DomainRuleError(
    'INVALID_BIGINT_MASS',
    `${fieldName} must be a bigint, safe integer, or decimal integer string.`,
    { fieldName, value: String(value) },
  );
}

const exactBigIntSchema = z.custom<ExactBigIntInput>(
  (value) => {
    if (typeof value === 'bigint') {
      return true;
    }
    if (typeof value === 'number') {
      return Number.isFinite(value) && Number.isSafeInteger(value);
    }
    if (typeof value === 'string') {
      return /^-?\d+$/.test(value.trim());
    }
    return false;
  },
  {
    message:
      'Must be an exact integer (bigint, safe integer, or decimal integer string).',
  },
);

const nonNegativeBigIntInputSchema = exactBigIntSchema.refine(
  (value) => parseExactBigInt(value, 'quantity') >= 0n,
  { message: 'Quantity must be non-negative (>= 0).' },
);

export const CtlsClassQuantityInputSchema = z
  .object({
    massTenthGrams: nonNegativeBigIntInputSchema,
    discreteUnits: z.number().int().min(0),
  })
  .strict();

export const CraB300BalancesInputSchema = z
  .object({
    floweringMassTenthGrams: nonNegativeBigIntInputSchema,
    nonFloweringMassTenthGrams: nonNegativeBigIntInputSchema,
    vegetativePlants: z.number().int().min(0),
    extractTotalThcMg: nonNegativeBigIntInputSchema,
  })
  .strict();

const PartialCtlsBalancesInputSchema = z.record(
  z.enum(CTLS_REPORTING_CLASSES),
  CtlsClassQuantityInputSchema.nullable().optional(),
);

export const ExportCtlsMonthlyCommandSchema = z
  .object({
    action: z.literal('export-ctls').optional(),
    idempotencyKey: z.string().uuid(),
    reportingPeriod: z.string().trim().regex(REPORTING_PERIOD_REGEX, {
      message: 'reportingPeriod must be YYYY-MM (UTC calendar month).',
    }),
    format: z.enum(['csv', 'json']).optional().default('csv'),
    reportedClosingByClass: PartialCtlsBalancesInputSchema.optional().default({}),
    priorPeriodClosingByClass: PartialCtlsBalancesInputSchema.nullable().optional(),
    allowAmendedExport: z.boolean().optional(),
    amendmentReasonNote: z.string().trim().min(5).max(1000).nullable().optional(),
  })
  .strict();

export type ExportCtlsMonthlyCommand = z.infer<
  typeof ExportCtlsMonthlyCommandSchema
>;

export const ExportCraB300MonthlyCommandSchema = z
  .object({
    action: z.literal('export-b300').optional(),
    idempotencyKey: z.string().uuid(),
    reportingPeriod: z.string().trim().regex(REPORTING_PERIOD_REGEX, {
      message: 'reportingPeriod must be YYYY-MM (UTC calendar month).',
    }),
    format: z.enum(['csv', 'json']).optional().default('csv'),
    reportedClosingBalances: CraB300BalancesInputSchema.nullable().optional(),
    priorPeriodClosingBalances: CraB300BalancesInputSchema.nullable().optional(),
    allowAmendedExport: z.boolean().optional(),
    amendmentReasonNote: z.string().trim().min(5).max(1000).nullable().optional(),
  })
  .strict();

export type ExportCraB300MonthlyCommand = z.infer<
  typeof ExportCraB300MonthlyCommandSchema
>;

export const RecordLabCoaCommandSchema = z
  .object({
    action: z.literal('record-coa').optional(),
    idempotencyKey: z.string().uuid(),
    lotId: z.string().uuid().optional(),
    lotBarcode: z.string().trim().min(1).max(64).optional(),
    coaStorageKey: z.string().trim().min(1).max(512),
    coaSha256Hash: z.string().trim().min(1).max(128).nullable().optional(),
    coaCertificateNumber: z.string().trim().min(1).max(128),
    labName: z.string().trim().min(1).max(200),
    testedAt: z.string().trim().min(1).max(64),
    thcPctBps: z.number().int().min(0).max(10_000).nullable().optional(),
    terpenePctBps: z.number().int().min(0).max(10_000).nullable().optional(),
    moisturePctBps: z.number().int().min(0).max(10_000).nullable().optional(),
    microbialPass: z.boolean().nullable().optional(),
    heavyMetalsPass: z.boolean().nullable().optional(),
    pesticidesPass: z.boolean().nullable().optional(),
  })
  .strict()
  .refine((val) => Boolean(val.lotId || val.lotBarcode), {
    message: 'Either lotId or lotBarcode must be provided.',
  });

export type RecordLabCoaCommand = z.infer<typeof RecordLabCoaCommandSchema>;

export const UpdateRegulatoryMetadataCommandSchema = z
  .object({
    action: z.literal('update-regulatory-metadata').optional(),
    idempotencyKey: z.string().uuid(),
    lotId: z.string().uuid(),
    expectedVersion: z.number().int().min(1),
    nncpNoticeId: z.string().trim().max(128).nullable().optional(),
    nncpSubmittedAt: z.string().trim().max(64).nullable().optional(),
    pcpDocumentStorageKey: z.string().trim().max(512).nullable().optional(),
    pcpSha256Hash: z.string().trim().max(128).nullable().optional(),
    releaseProductClass: z
      .enum(CANNABIS_RELEASE_PRODUCT_CLASSES)
      .nullable()
      .optional(),
  })
  .strict();

export type UpdateRegulatoryMetadataCommand = z.infer<
  typeof UpdateRegulatoryMetadataCommandSchema
>;

export const SetComplianceHoldCommandSchema = z
  .object({
    action: z.literal('set-compliance-hold').optional(),
    idempotencyKey: z.string().uuid(),
    lotId: z.string().uuid(),
    expectedVersion: z.number().int().min(1),
    complianceHold: z.boolean(),
    reasonNote: z.string().trim().min(5).max(1000),
  })
  .strict();

export type SetComplianceHoldCommand = z.infer<
  typeof SetComplianceHoldCommandSchema
>;

export const ReleaseLotCommandSchema = z
  .object({
    action: z.literal('release-lot').optional(),
    idempotencyKey: z.string().uuid(),
    lotId: z.string().uuid(),
    expectedVersion: z.number().int().min(1),
    productClass: z
      .enum(CANNABIS_RELEASE_PRODUCT_CLASSES)
      .nullable()
      .optional(),
    isNonDiscreteContainer: z.boolean().optional(),
    containerTotalThcMg: nonNegativeBigIntInputSchema.nullable().optional(),
    requireAllContaminantPanels: z.boolean().optional(),
    releaseNote: z.string().trim().max(1000).nullable().optional(),
  })
  .strict();

export type ReleaseLotCommand = z.infer<typeof ReleaseLotCommandSchema>;

// ============================================================================
// UTC Reporting Period & Idempotency Helpers
// ============================================================================

export function parseReportingPeriodBounds(reportingPeriod: string): {
  readonly reportingPeriod: string;
  readonly year: number;
  readonly month: number;
  readonly periodStartUtc: Date;
  readonly periodEndExclusiveUtc: Date;
} {
  const trimmed = reportingPeriod.trim();
  const match = REPORTING_PERIOD_REGEX.exec(trimmed);
  if (!match) {
    throw new ComplianceReportingError(
      'INVALID_COMPLIANCE_INPUT',
      `reportingPeriod "${reportingPeriod}" must be formatted as YYYY-MM.`,
    );
  }
  const year = Number(trimmed.slice(0, 4));
  const month = Number(trimmed.slice(5, 7));
  const periodStartUtc = new Date(Date.UTC(year, month - 1, 1, 0, 0, 0, 0));
  const periodEndExclusiveUtc = new Date(
    Date.UTC(month === 12 ? year + 1 : year, month === 12 ? 0 : month, 1, 0, 0, 0, 0),
  );
  return {
    reportingPeriod: trimmed,
    year,
    month,
    periodStartUtc,
    periodEndExclusiveUtc,
  };
}

export function getPreviousReportingPeriod(reportingPeriod: string): string {
  const { year, month } = parseReportingPeriodBounds(reportingPeriod);
  if (month === 1) {
    return `${String(year - 1).padStart(4, '0')}-12`;
  }
  return `${String(year).padStart(4, '0')}-${String(month - 1).padStart(2, '0')}`;
}

export { getCurrentUtcReportingPeriod };

export function parseIsoTimestampOrThrow(
  raw: string,
  fieldName: string,
): Date {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new ComplianceReportingError(
      'INVALID_COMPLIANCE_INPUT',
      `${fieldName} must be a valid ISO-8601 timestamp string.`,
    );
  }
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    throw new ComplianceReportingError(
      'INVALID_COMPLIANCE_INPUT',
      `${fieldName} is not a valid timestamp ("${raw}").`,
    );
  }
  return parsed;
}

export function deriveIssue25ReceiptAuditId(
  organizationId: string,
  idempotencyKey: string,
): string {
  if (!isValidUuid(organizationId) || !isValidUuid(idempotencyKey)) {
    throw new ComplianceReportingError(
      'INVALID_COMPLIANCE_INPUT',
      'organizationId and idempotencyKey must be valid UUIDs.',
    );
  }
  const digest = createHash('sha256')
    .update(
      `${ISSUE25_COMMAND_RECEIPT_NAMESPACE}:${organizationId.toLowerCase()}:${idempotencyKey.toLowerCase()}`,
    )
    .digest();

  const bytes = Uint8Array.from(digest.subarray(0, 16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;

  const hex = Buffer.from(bytes).toString('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join('-');
}

function canonicalizeJsonValue(value: unknown): unknown {
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJsonValue(item));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const val = (value as Record<string, unknown>)[key];
      if (val !== undefined) {
        out[key] = canonicalizeJsonValue(val);
      }
    }
    return out;
  }
  return value;
}

export function computeIssue25CommandFingerprint(params: {
  readonly organizationId: string;
  readonly actorUserId: string;
  readonly action: ComplianceReportingCommandAction;
  readonly payload: Record<string, unknown>;
}): string {
  const canonical = JSON.stringify(
    canonicalizeJsonValue({
      schemaVersion: COMPLIANCE_REPORTING_RECEIPT_SCHEMA_VERSION,
      organizationId: params.organizationId.toLowerCase(),
      actorUserId: params.actorUserId.toLowerCase(),
      action: params.action,
      payload: params.payload,
    }),
  );
  return createHash('sha256').update(canonical).digest('hex');
}

export interface StoredIssue25CommandReceipt {
  readonly auditLogId: string;
  readonly schemaVersion: number;
  readonly idempotencyKey: string;
  readonly action: ComplianceReportingCommandAction;
  readonly commandFingerprint: string;
  readonly result: Record<string, unknown>;
}

export function parseIssue25ReceiptNextState(
  auditLogId: string,
  nextState: unknown,
): StoredIssue25CommandReceipt | null {
  if (!nextState || typeof nextState !== 'object' || Array.isArray(nextState)) {
    return null;
  }
  const receipt = (nextState as Record<string, unknown>).commandReceipt;
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) {
    return null;
  }
  const r = receipt as Record<string, unknown>;
  if (
    r.schemaVersion !== COMPLIANCE_REPORTING_RECEIPT_SCHEMA_VERSION ||
    typeof r.idempotencyKey !== 'string' ||
    typeof r.action !== 'string' ||
    typeof r.commandFingerprint !== 'string' ||
    r.commandFingerprint.length === 0 ||
    !r.result ||
    typeof r.result !== 'object' ||
    Array.isArray(r.result)
  ) {
    return null;
  }
  return {
    auditLogId: auditLogId.toLowerCase(),
    schemaVersion: r.schemaVersion,
    idempotencyKey: r.idempotencyKey.toLowerCase(),
    action: r.action as ComplianceReportingCommandAction,
    commandFingerprint: r.commandFingerprint,
    result: r.result as Record<string, unknown>,
  };
}

// ============================================================================
// Filing Receipt Chain-Tip Resolution & Serialization DTOs
// ============================================================================

export interface CtlsClassQuantityJson {
  readonly massTenthGrams: string;
  readonly discreteUnits: number;
}

export interface CraB300BalancesJson {
  readonly floweringMassTenthGrams: string;
  readonly nonFloweringMassTenthGrams: string;
  readonly vegetativePlants: number;
  readonly extractTotalThcMg: string;
}

export interface FilingReceiptMetadata {
  readonly auditLogId: string;
  readonly reportingPeriod: string;
  readonly amendmentSequence: number;
  readonly amendsAuditLogId: string | null;
  readonly amendmentReasonNote: string | null;
  readonly csvSha256Hash: string;
  readonly exportedAt: string;
  readonly exportedByUserId: string;
}

export interface StoredCtlsFilingReceipt extends FilingReceiptMetadata {
  readonly reportKind: 'CTLS';
  readonly ledgerCumulativeClosingByClass: Record<
    CtlsReportingClass,
    CtlsClassQuantity
  >;
  readonly expectedClosingByClass: Record<
    CtlsReportingClass,
    CtlsClassQuantity
  >;
  readonly reportedClosingByClass: Record<
    CtlsReportingClass,
    CtlsClassQuantity
  >;
}

export interface StoredCraB300FilingReceipt extends FilingReceiptMetadata {
  readonly reportKind: 'B300';
  readonly ledgerCumulativeClosingBalances: CraB300ScheduleBalances;
  readonly reportedClosingBalances: CraB300ScheduleBalances;
}

/**
 * Deterministically resolves the authoritative filing receipt for a given
 * `(organizationId, action, reportingPeriod)` by verifying the monotonic
 * `amendmentSequence` + `amendsAuditLogId` chain and returning the unique
 * unreferenced chain tip. Never relies on `createdAt DESC, id DESC` to break
 * same-millisecond non-monotonic UUID ties.
 */
export function resolveAuthoritativeFilingReceipt<
  T extends FilingReceiptMetadata,
>(receipts: readonly T[]): T | null {
  if (receipts.length === 0) {
    return null;
  }

  const byId = new Map<string, T>();
  const seenSequences = new Set<number>();

  for (const receipt of receipts) {
    const id = receipt.auditLogId.toLowerCase();
    if (byId.has(id)) {
      throw new ComplianceReportingError(
        'COMPLIANCE_INTEGRITY_ERROR',
        `Duplicate AuditLog id "${id}" in filing amendment chain for period "${receipt.reportingPeriod}".`,
      );
    }
    if (
      typeof receipt.amendmentSequence !== 'number' ||
      !Number.isSafeInteger(receipt.amendmentSequence) ||
      receipt.amendmentSequence < 0
    ) {
      throw new ComplianceReportingError(
        'COMPLIANCE_INTEGRITY_ERROR',
        `Invalid amendmentSequence "${String(receipt.amendmentSequence)}" on filing receipt "${id}".`,
      );
    }
    if (seenSequences.has(receipt.amendmentSequence)) {
      throw new ComplianceReportingError(
        'COMPLIANCE_INTEGRITY_ERROR',
        `Duplicate amendmentSequence ${receipt.amendmentSequence} in filing chain for period "${receipt.reportingPeriod}".`,
      );
    }
    seenSequences.add(receipt.amendmentSequence);
    byId.set(id, receipt);
  }

  const supersededIds = new Set<string>();
  for (const receipt of receipts) {
    const id = receipt.auditLogId.toLowerCase();
    const targetId = receipt.amendsAuditLogId
      ? receipt.amendsAuditLogId.toLowerCase()
      : null;

    if (targetId === null) {
      if (receipt.amendmentSequence !== 0) {
        throw new ComplianceReportingError(
          'COMPLIANCE_INTEGRITY_ERROR',
          `Filing receipt "${id}" has amendmentSequence ${receipt.amendmentSequence} without amendsAuditLogId.`,
        );
      }
      continue;
    }

    if (targetId === id) {
      throw new ComplianceReportingError(
        'COMPLIANCE_INTEGRITY_ERROR',
        `Filing receipt "${id}" cannot amend itself.`,
      );
    }

    const parent = byId.get(targetId);
    if (!parent) {
      throw new ComplianceReportingError(
        'COMPLIANCE_INTEGRITY_ERROR',
        `Filing receipt "${id}" references missing amendsAuditLogId "${targetId}".`,
      );
    }
    if (receipt.amendmentSequence <= parent.amendmentSequence) {
      throw new ComplianceReportingError(
        'COMPLIANCE_INTEGRITY_ERROR',
        `Filing receipt "${id}" has non-monotonic amendmentSequence ${receipt.amendmentSequence} <= parent ${parent.amendmentSequence}.`,
      );
    }
    if (supersededIds.has(targetId)) {
      throw new ComplianceReportingError(
        'COMPLIANCE_INTEGRITY_ERROR',
        `Forked filing amendment chain detected at superseded receipt "${targetId}".`,
      );
    }
    supersededIds.add(targetId);
  }

  const tips = receipts.filter(
    (r) => !supersededIds.has(r.auditLogId.toLowerCase()),
  );
  if (tips.length !== 1) {
    throw new ComplianceReportingError(
      'COMPLIANCE_INTEGRITY_ERROR',
      `Corrupted filing amendment chain: expected exactly 1 unreferenced chain tip, found ${tips.length}.`,
    );
  }
  return tips[0]!;
}

export function serializeCtlsBalancesToJson(
  balances: Readonly<Record<CtlsReportingClass, CtlsClassQuantity>>,
): Record<CtlsReportingClass, CtlsClassQuantityJson> {
  const out = {} as Record<CtlsReportingClass, CtlsClassQuantityJson>;
  for (const cls of CTLS_REPORTING_CLASSES) {
    const qty = balances[cls] ?? { massTenthGrams: 0n, discreteUnits: 0 };
    out[cls] = {
      massTenthGrams: qty.massTenthGrams.toString(),
      discreteUnits: qty.discreteUnits,
    };
  }
  return out;
}

export function parseCtlsBalancesFromJson(
  raw: unknown,
  label: string,
): Record<CtlsReportingClass, CtlsClassQuantity> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ComplianceReportingError(
      'COMPLIANCE_INTEGRITY_ERROR',
      `Stored ${label} CTLS snapshot is malformed.`,
    );
  }
  const rec = raw as Record<string, unknown>;
  const out = {} as Record<CtlsReportingClass, CtlsClassQuantity>;
  for (const cls of CTLS_REPORTING_CLASSES) {
    const entry = rec[cls];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new ComplianceReportingError(
        'COMPLIANCE_INTEGRITY_ERROR',
        `Stored ${label} is missing CTLS class "${cls}".`,
      );
    }
    const obj = entry as Record<string, unknown>;
    const mass = parseExactBigInt(obj.massTenthGrams, `${label}.${cls}.massTenthGrams`);
    if (
      typeof obj.discreteUnits !== 'number' ||
      !Number.isSafeInteger(obj.discreteUnits) ||
      obj.discreteUnits < 0
    ) {
      throw new ComplianceReportingError(
        'COMPLIANCE_INTEGRITY_ERROR',
        `Stored ${label}.${cls}.discreteUnits is invalid.`,
      );
    }
    out[cls] = { massTenthGrams: mass, discreteUnits: obj.discreteUnits };
  }
  return out;
}

export function serializeB300BalancesToJson(
  balances: CraB300ScheduleBalances,
): CraB300BalancesJson {
  return {
    floweringMassTenthGrams: balances.floweringMassTenthGrams.toString(),
    nonFloweringMassTenthGrams: balances.nonFloweringMassTenthGrams.toString(),
    vegetativePlants: balances.vegetativePlants,
    extractTotalThcMg: balances.extractTotalThcMg.toString(),
  };
}

export function parseB300BalancesFromJson(
  raw: unknown,
  label: string,
): CraB300ScheduleBalances {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ComplianceReportingError(
      'COMPLIANCE_INTEGRITY_ERROR',
      `Stored ${label} CRA B300 snapshot is malformed.`,
    );
  }
  const obj = raw as Record<string, unknown>;
  const floweringMassTenthGrams = parseExactBigInt(
    obj.floweringMassTenthGrams,
    `${label}.floweringMassTenthGrams`,
  );
  const nonFloweringMassTenthGrams = parseExactBigInt(
    obj.nonFloweringMassTenthGrams,
    `${label}.nonFloweringMassTenthGrams`,
  );
  const extractTotalThcMg = parseExactBigInt(
    obj.extractTotalThcMg,
    `${label}.extractTotalThcMg`,
  );
  if (
    typeof obj.vegetativePlants !== 'number' ||
    !Number.isSafeInteger(obj.vegetativePlants) ||
    obj.vegetativePlants < 0
  ) {
    throw new ComplianceReportingError(
      'COMPLIANCE_INTEGRITY_ERROR',
      `Stored ${label}.vegetativePlants is invalid.`,
    );
  }
  return {
    floweringMassTenthGrams,
    nonFloweringMassTenthGrams,
    vegetativePlants: obj.vegetativePlants,
    extractTotalThcMg,
  };
}

export function parseStoredCtlsFilingReceipt(
  auditLogId: string,
  nextState: unknown,
): StoredCtlsFilingReceipt | null {
  if (!nextState || typeof nextState !== 'object' || Array.isArray(nextState)) {
    return null;
  }
  const r = nextState as Record<string, unknown>;
  const filing = r.filingSnapshot;
  if (!filing || typeof filing !== 'object' || Array.isArray(filing)) {
    return null;
  }
  const f = filing as Record<string, unknown>;
  if (
    f.reportKind !== 'CTLS' ||
    typeof f.reportingPeriod !== 'string' ||
    typeof f.amendmentSequence !== 'number' ||
    typeof f.csvSha256Hash !== 'string' ||
    typeof f.exportedAt !== 'string' ||
    typeof f.exportedByUserId !== 'string'
  ) {
    return null;
  }
  return {
    reportKind: 'CTLS',
    auditLogId: auditLogId.toLowerCase(),
    reportingPeriod: f.reportingPeriod,
    amendmentSequence: f.amendmentSequence,
    amendsAuditLogId:
      typeof f.amendsAuditLogId === 'string'
        ? f.amendsAuditLogId.toLowerCase()
        : null,
    amendmentReasonNote:
      typeof f.amendmentReasonNote === 'string' ? f.amendmentReasonNote : null,
    csvSha256Hash: f.csvSha256Hash,
    exportedAt: f.exportedAt,
    exportedByUserId: f.exportedByUserId.toLowerCase(),
    ledgerCumulativeClosingByClass: parseCtlsBalancesFromJson(
      f.ledgerCumulativeClosingByClass,
      'ledgerCumulativeClosingByClass',
    ),
    expectedClosingByClass: parseCtlsBalancesFromJson(
      f.expectedClosingByClass,
      'expectedClosingByClass',
    ),
    reportedClosingByClass: parseCtlsBalancesFromJson(
      f.reportedClosingByClass,
      'reportedClosingByClass',
    ),
  };
}

export function parseStoredCraB300FilingReceipt(
  auditLogId: string,
  nextState: unknown,
): StoredCraB300FilingReceipt | null {
  if (!nextState || typeof nextState !== 'object' || Array.isArray(nextState)) {
    return null;
  }
  const r = nextState as Record<string, unknown>;
  const filing = r.filingSnapshot;
  if (!filing || typeof filing !== 'object' || Array.isArray(filing)) {
    return null;
  }
  const f = filing as Record<string, unknown>;
  if (
    f.reportKind !== 'B300' ||
    typeof f.reportingPeriod !== 'string' ||
    typeof f.amendmentSequence !== 'number' ||
    typeof f.csvSha256Hash !== 'string' ||
    typeof f.exportedAt !== 'string' ||
    typeof f.exportedByUserId !== 'string'
  ) {
    return null;
  }
  return {
    reportKind: 'B300',
    auditLogId: auditLogId.toLowerCase(),
    reportingPeriod: f.reportingPeriod,
    amendmentSequence: f.amendmentSequence,
    amendsAuditLogId:
      typeof f.amendsAuditLogId === 'string'
        ? f.amendsAuditLogId.toLowerCase()
        : null,
    amendmentReasonNote:
      typeof f.amendmentReasonNote === 'string' ? f.amendmentReasonNote : null,
    csvSha256Hash: f.csvSha256Hash,
    exportedAt: f.exportedAt,
    exportedByUserId: f.exportedByUserId.toLowerCase(),
    ledgerCumulativeClosingBalances: parseB300BalancesFromJson(
      f.ledgerCumulativeClosingBalances,
      'ledgerCumulativeClosingBalances',
    ),
    reportedClosingBalances: parseB300BalancesFromJson(
      f.reportedClosingBalances,
      'reportedClosingBalances',
    ),
  };
}

// ============================================================================
// Pure Domain & Ledger Folding Helpers
// ============================================================================

export interface ComplianceCanonicalEventRecord {
  readonly id: string;
  readonly organizationId: string;
  readonly cannabisLotId: string;
  readonly eventType: CanonicalCannabisEventType;
  readonly ctlsReportingCategory: CtlsReportingClass;
  readonly netMassTenthGrams: bigint;
  readonly flowerMassTenthGrams: bigint;
  readonly nonFlowerMassTenthGrams: bigint;
  readonly discreteUnits: number;
  readonly totalThcMg: bigint | null;
  readonly destructionLogId: string | null;
  readonly destructionStream: CannabisDestructionStream | null;
  readonly occurredAt: Date;
}

export interface ComplianceLotRecord {
  readonly id: string;
  readonly organizationId: string;
  readonly lotBarcode: string;
  readonly strainId: string;
  readonly strainName: string;
  readonly lotStage: CannabisLotStage;
  readonly pathogenStatus: CannabisPathogenStatus;
  readonly trackingUnit: CannabisTrackingUnit;
  readonly discreteUnits: number;
  readonly netMassTenthGrams: bigint;
  readonly flowerMassTenthGrams: bigint;
  readonly nonFlowerMassTenthGrams: bigint;
  readonly totalThcMg: bigint | null;
  readonly isGrownOnSite: boolean;
  readonly roomCode: string | null;
  readonly complianceHold: boolean;
  readonly labCoaStorageKey: string | null;
  readonly nncpNoticeId: string | null;
  readonly nncpSubmittedAt: Date | null;
  readonly pcpDocumentStorageKey: string | null;
  readonly pcpSha256Hash: string | null;
  readonly releaseProductClass: CannabisReleaseProductClass | null;
  readonly qapReleasedAt: Date | null;
  readonly qapReleasedByUserId: string | null;
  readonly version: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface LabCoaRecordEntity {
  readonly id: string;
  readonly organizationId: string;
  readonly cannabisLotId: string;
  readonly coaStorageKey: string;
  readonly coaSha256Hash: string | null;
  readonly coaCertificateNumber: string;
  readonly labName: string;
  readonly thcPctBps: number | null;
  readonly terpenePctBps: number | null;
  readonly moisturePctBps: number | null;
  readonly microbialPass: boolean | null;
  readonly heavyMetalsPass: boolean | null;
  readonly pesticidesPass: boolean | null;
  readonly testedAt: Date;
  readonly recordedByUserId: string;
  readonly createdAt: Date;
}

export function compareLabCoaChronologicalDesc(
  a: Pick<LabCoaRecordEntity, 'id' | 'testedAt' | 'createdAt'>,
  b: Pick<LabCoaRecordEntity, 'id' | 'testedAt' | 'createdAt'>,
): number {
  const testedDiff = b.testedAt.getTime() - a.testedAt.getTime();
  if (testedDiff !== 0) {
    return testedDiff;
  }
  const createdDiff = b.createdAt.getTime() - a.createdAt.getTime();
  if (createdDiff !== 0) {
    return createdDiff;
  }
  return b.id.localeCompare(a.id);
}

export function hasExplicitCoaPanelFailure(coa: {
  readonly microbialPass?: boolean | null;
  readonly heavyMetalsPass?: boolean | null;
  readonly pesticidesPass?: boolean | null;
}): boolean {
  return (
    coa.microbialPass === false ||
    coa.heavyMetalsPass === false ||
    coa.pesticidesPass === false
  );
}

function isCtlsReportingClass(value: unknown): value is CtlsReportingClass {
  return (
    typeof value === 'string' &&
    (CTLS_REPORTING_CLASSES as readonly string[]).includes(value)
  );
}

function isDestructionStream(value: unknown): value is CannabisDestructionStream {
  return (
    typeof value === 'string' &&
    (CANNABIS_DESTRUCTION_STREAMS as readonly string[]).includes(value)
  );
}

export function foldHistoricalLedgerOpeningBalances(params: {
  readonly organizationId: string;
  readonly events: readonly ComplianceCanonicalEventRecord[];
}): {
  readonly ctlsByClass: Record<CtlsReportingClass, CtlsClassQuantity>;
  readonly b300: CraB300ScheduleBalances;
  readonly excludedCultivationWasteEventIds: readonly string[];
} {
  const ctlsMass = new Map<CtlsReportingClass, bigint>();
  const ctlsUnits = new Map<CtlsReportingClass, number>();
  for (const cls of CTLS_REPORTING_CLASSES) {
    ctlsMass.set(cls, 0n);
    ctlsUnits.set(cls, 0);
  }

  let floweringMassTenthGrams = 0n;
  let nonFloweringMassTenthGrams = 0n;
  let vegetativePlants = 0;
  let extractTotalThcMg = 0n;

  const seenIds = new Set<string>();
  const excludedCultivationWasteEventIds: string[] = [];

  for (const ev of params.events) {
    if (seenIds.has(ev.id)) {
      throw new DomainRuleError(
        'DUPLICATE_ENTITY_ID',
        `Duplicate CanonicalInventoryEvent "${ev.id}" in historical ledger fold.`,
        { eventId: ev.id },
      );
    }
    seenIds.add(ev.id);

    if (ev.organizationId !== params.organizationId) {
      throw new DomainRuleError(
        'ORGANIZATION_MISMATCH',
        `CanonicalInventoryEvent "${ev.id}" belongs to "${ev.organizationId}", expected "${params.organizationId}".`,
      );
    }

    if (!isCtlsReportingClass(ev.ctlsReportingCategory)) {
      throw new DomainRuleError(
        'INVALID_CTLS_CLASS',
        `Invalid ctlsReportingCategory "${String(ev.ctlsReportingCategory)}" on historical event "${ev.id}".`,
      );
    }

    const totalThc = ev.totalThcMg ?? 0n;
    if (
      totalThc !== 0n &&
      (ev.flowerMassTenthGrams !== 0n || ev.nonFlowerMassTenthGrams !== 0n)
    ) {
      throw new DomainRuleError(
        'B300_AMBIGUOUS_DUTY_BASIS',
        `Historical event "${ev.id}" mixes extract totalThcMg with anatomical flower/non-flower mass.`,
        { eventId: ev.id },
      );
    }

    if (ev.eventType === 'DESTRUCTION_DISPOSAL') {
      if (!isDestructionStream(ev.destructionStream)) {
        throw new DomainRuleError(
          'DESTRUCTION_STREAM_REQUIRED',
          `Historical DESTRUCTION_DISPOSAL event "${ev.id}" must include joined destructionStream.`,
          { eventId: ev.id },
        );
      }
      if (ev.destructionStream === 'CULTIVATION_WASTE') {
        excludedCultivationWasteEventIds.push(ev.id);
        continue;
      }
    }

    ctlsMass.set(
      ev.ctlsReportingCategory,
      ctlsMass.get(ev.ctlsReportingCategory)! + ev.netMassTenthGrams,
    );
    ctlsUnits.set(
      ev.ctlsReportingCategory,
      ctlsUnits.get(ev.ctlsReportingCategory)! + ev.discreteUnits,
    );

    floweringMassTenthGrams += ev.flowerMassTenthGrams;
    nonFloweringMassTenthGrams += ev.nonFlowerMassTenthGrams;
    extractTotalThcMg += totalThc;
    if (ev.ctlsReportingCategory === 'VEGETATIVE_PLANTS') {
      vegetativePlants += ev.discreteUnits;
    }
  }

  const ctlsByClass = {} as Record<CtlsReportingClass, CtlsClassQuantity>;
  for (const cls of CTLS_REPORTING_CLASSES) {
    const mass = ctlsMass.get(cls)!;
    const units = ctlsUnits.get(cls)!;
    if (mass < 0n || units < 0) {
      throw new ComplianceReportingError(
        'COMPLIANCE_INTEGRITY_ERROR',
        `Historical folded CTLS opening balance for "${cls}" cannot be negative (${mass.toString()} tenth-g, ${units} units).`,
      );
    }
    ctlsByClass[cls] = { massTenthGrams: mass, discreteUnits: units };
  }

  if (
    floweringMassTenthGrams < 0n ||
    nonFloweringMassTenthGrams < 0n ||
    vegetativePlants < 0 ||
    extractTotalThcMg < 0n
  ) {
    throw new ComplianceReportingError(
      'COMPLIANCE_INTEGRITY_ERROR',
      'Historical folded CRA Form B300 opening balance cannot be negative.',
    );
  }

  return {
    ctlsByClass,
    b300: {
      floweringMassTenthGrams,
      nonFloweringMassTenthGrams,
      vegetativePlants,
      extractTotalThcMg,
    },
    excludedCultivationWasteEventIds,
  };
}

export function resolveLotEstablishedCtlsCategory(params: {
  readonly lot: Pick<
    ComplianceLotRecord,
    | 'id'
    | 'lotStage'
    | 'flowerMassTenthGrams'
    | 'nonFlowerMassTenthGrams'
    | 'totalThcMg'
  >;
  readonly events: readonly Pick<
    ComplianceCanonicalEventRecord,
    'ctlsReportingCategory'
  >[];
}): CtlsReportingClass {
  let priorCategory: CtlsReportingClass | null = null;
  for (const ev of params.events) {
    if (!isCtlsReportingClass(ev.ctlsReportingCategory)) {
      throw new ComplianceReportingError(
        'COMPLIANCE_INTEGRITY_ERROR',
        `Lot "${params.lot.id}" has invalid historical ctlsReportingCategory "${String(ev.ctlsReportingCategory)}".`,
      );
    }
    if (priorCategory === null) {
      priorCategory = ev.ctlsReportingCategory;
    } else if (priorCategory !== ev.ctlsReportingCategory) {
      throw new ComplianceReportingError(
        'COMPLIANCE_INTEGRITY_ERROR',
        `Lot "${params.lot.id}" has conflicting CTLS categories ("${priorCategory}" vs "${ev.ctlsReportingCategory}").`,
      );
    }
  }

  if (priorCategory !== null) {
    return resolveImmutableLotCtlsCategory({
      lotId: params.lot.id,
      lotStage: params.lot.lotStage,
      priorCtlsCategory: priorCategory,
      flowerMassTenthGrams: params.lot.flowerMassTenthGrams,
      nonFlowerMassTenthGrams: params.lot.nonFlowerMassTenthGrams,
      totalThcMg: params.lot.totalThcMg,
    });
  }

  return mapCannabisLotStageToCtlsCategory({
    lotStage: params.lot.lotStage,
    flowerMassTenthGrams: params.lot.flowerMassTenthGrams,
    nonFlowerMassTenthGrams: params.lot.nonFlowerMassTenthGrams,
    totalThcMg: params.lot.totalThcMg,
  });
}

export function aggregateLiveLotBalances(params: {
  readonly lots: readonly ComplianceLotRecord[];
  readonly eventsByLotId: ReadonlyMap<
    string,
    readonly ComplianceCanonicalEventRecord[]
  >;
}): {
  readonly ctlsByClass: Record<CtlsReportingClass, CtlsClassQuantity>;
  readonly b300: CraB300ScheduleBalances;
  readonly lotCategoryById: ReadonlyMap<string, CtlsReportingClass>;
} {
  const ctlsMass = new Map<CtlsReportingClass, bigint>();
  const ctlsUnits = new Map<CtlsReportingClass, number>();
  for (const cls of CTLS_REPORTING_CLASSES) {
    ctlsMass.set(cls, 0n);
    ctlsUnits.set(cls, 0);
  }

  let floweringMassTenthGrams = 0n;
  let nonFloweringMassTenthGrams = 0n;
  let vegetativePlants = 0;
  let extractTotalThcMg = 0n;
  const lotCategoryById = new Map<string, CtlsReportingClass>();

  for (const lot of params.lots) {
    const events = params.eventsByLotId.get(lot.id) ?? [];
    const category = resolveLotEstablishedCtlsCategory({ lot, events });
    lotCategoryById.set(lot.id, category);

    ctlsMass.set(category, ctlsMass.get(category)! + lot.netMassTenthGrams);
    ctlsUnits.set(category, ctlsUnits.get(category)! + lot.discreteUnits);

    floweringMassTenthGrams += lot.flowerMassTenthGrams;
    nonFloweringMassTenthGrams += lot.nonFlowerMassTenthGrams;
    extractTotalThcMg += lot.totalThcMg ?? 0n;
    if (category === 'VEGETATIVE_PLANTS') {
      vegetativePlants += lot.discreteUnits;
    }
  }

  const ctlsByClass = {} as Record<CtlsReportingClass, CtlsClassQuantity>;
  for (const cls of CTLS_REPORTING_CLASSES) {
    ctlsByClass[cls] = {
      massTenthGrams: ctlsMass.get(cls)!,
      discreteUnits: ctlsUnits.get(cls)!,
    };
  }

  return {
    ctlsByClass,
    b300: {
      floweringMassTenthGrams,
      nonFloweringMassTenthGrams,
      vegetativePlants,
      extractTotalThcMg,
    },
    lotCategoryById,
  };
}

/**
 * Enforces strict positive allowlists for `releaseProductClass` compatibility
 * with `lotStage` and established `ctlsReportingCategory`, preventing
 * `PACKAGED_RETAIL_UNIT` or finished lots from claiming `VEGETATIVE_PLANTS_OR_SEEDS`
 * to bypass Lab CoA verification or misclassifying extract lots as dried flower.
 */
export function assertStageAndCtlsProductClassCompatible(params: {
  readonly lotId: string;
  readonly lotStage: CannabisLotStage;
  readonly establishedCtlsCategory: CtlsReportingClass | null;
  readonly flowerMassTenthGrams: bigint;
  readonly nonFlowerMassTenthGrams: bigint;
  readonly totalThcMg: bigint | null;
  readonly productClass: CannabisReleaseProductClass;
}): void {
  const {
    lotId,
    lotStage,
    establishedCtlsCategory,
    flowerMassTenthGrams,
    nonFlowerMassTenthGrams,
    totalThcMg,
    productClass,
  } = params;

  if (lotStage !== 'PACKAGED_RETAIL_UNIT') {
    const expected = mapLotStageToReleaseProductClass(lotStage);
    if (productClass !== expected) {
      throw new ComplianceReportingError(
        'PRODUCT_CLASS_MISMATCH',
        `Lot "${lotId}" in stage "${lotStage}" must use releaseProductClass "${String(expected)}", got "${productClass}".`,
        { lotId, lotStage, expectedProductClass: expected, productClass },
      );
    }
    return;
  }

  if (productClass === 'VEGETATIVE_PLANTS_OR_SEEDS') {
    throw new ComplianceReportingError(
      'PRODUCT_CLASS_MISMATCH',
      `Lot "${lotId}" in stage PACKAGED_RETAIL_UNIT cannot use VEGETATIVE_PLANTS_OR_SEEDS.`,
      { lotId, lotStage, productClass },
    );
  }

  const hasAnatomical =
    flowerMassTenthGrams > 0n || nonFlowerMassTenthGrams > 0n;
  const hasThc = totalThcMg !== null && totalThcMg > 0n;

  const isDriedOrFresh =
    establishedCtlsCategory === 'PACKAGED_DRIED_AND_FRESH' || hasAnatomical;
  const isExtractOrOther =
    establishedCtlsCategory === 'PACKAGED_EXTRACTS_AND_OTHER' || hasThc;

  if (isDriedOrFresh && isExtractOrOther) {
    throw new ComplianceReportingError(
      'PRODUCT_CLASS_MISMATCH',
      `Lot "${lotId}" has conflicting PACKAGED_RETAIL_UNIT CTLS/B300 provenance.`,
      { lotId, establishedCtlsCategory },
    );
  }

  if (isDriedOrFresh) {
    if (
      productClass !== 'DRIED_CANNABIS' &&
      productClass !== 'FRESH_CANNABIS'
    ) {
      throw new ComplianceReportingError(
        'PRODUCT_CLASS_MISMATCH',
        `Lot "${lotId}" (PACKAGED_DRIED_AND_FRESH) only permits DRIED_CANNABIS or FRESH_CANNABIS, got "${productClass}".`,
        { lotId, establishedCtlsCategory, productClass },
      );
    }
    return;
  }

  if (isExtractOrOther) {
    if (
      productClass !== 'CANNABIS_EXTRACT' &&
      productClass !== 'CANNABIS_TOPICAL' &&
      productClass !== 'EDIBLE_CANNABIS'
    ) {
      throw new ComplianceReportingError(
        'PRODUCT_CLASS_MISMATCH',
        `Lot "${lotId}" (PACKAGED_EXTRACTS_AND_OTHER) only permits CANNABIS_EXTRACT, CANNABIS_TOPICAL, or EDIBLE_CANNABIS, got "${productClass}".`,
        { lotId, establishedCtlsCategory, productClass },
      );
    }
  }
}

export function resolveMergedRegulatoryMetadata(params: {
  readonly current: Pick<
    ComplianceLotRecord,
    | 'nncpNoticeId'
    | 'nncpSubmittedAt'
    | 'pcpDocumentStorageKey'
    | 'pcpSha256Hash'
    | 'releaseProductClass'
  >;
  readonly incoming: {
    readonly nncpNoticeId?: string | null;
    readonly nncpSubmittedAt?: string | null;
    readonly pcpDocumentStorageKey?: string | null;
    readonly pcpSha256Hash?: string | null;
    readonly releaseProductClass?: CannabisReleaseProductClass | null;
  };
}): {
  readonly nncpNoticeId: string | null;
  readonly nncpSubmittedAt: Date | null;
  readonly pcpDocumentStorageKey: string | null;
  readonly pcpSha256Hash: string | null;
  readonly releaseProductClass: CannabisReleaseProductClass | null;
} {
  const normalizeOptionalStr = (
    val: string | null | undefined,
    fallback: string | null,
  ): string | null => {
    if (val === undefined) {
      return fallback;
    }
    if (val === null) {
      return null;
    }
    const trimmed = val.trim();
    return trimmed.length > 0 ? trimmed : null;
  };

  const nncpNoticeId = normalizeOptionalStr(
    params.incoming.nncpNoticeId,
    params.current.nncpNoticeId,
  );
  const nncpSubmittedAt =
    params.incoming.nncpSubmittedAt === undefined
      ? params.current.nncpSubmittedAt
      : params.incoming.nncpSubmittedAt === null
        ? null
        : parseIsoTimestampOrThrow(
            params.incoming.nncpSubmittedAt,
            'nncpSubmittedAt',
          );

  const pcpDocumentStorageKey = normalizeOptionalStr(
    params.incoming.pcpDocumentStorageKey,
    params.current.pcpDocumentStorageKey,
  );

  let pcpSha256Hash: string | null;
  if (
    params.incoming.pcpDocumentStorageKey !== undefined &&
    pcpDocumentStorageKey === null &&
    params.incoming.pcpSha256Hash === undefined
  ) {
    // Clearing PCP storage key automatically clears its companion SHA-256 hash
    pcpSha256Hash = null;
  } else {
    pcpSha256Hash = normalizeOptionalStr(
      params.incoming.pcpSha256Hash,
      params.current.pcpSha256Hash,
    );
  }

  if (pcpDocumentStorageKey === null && pcpSha256Hash !== null) {
    throw new ComplianceReportingError(
      'INVALID_COMPLIANCE_INPUT',
      'pcpSha256Hash cannot be retained when pcpDocumentStorageKey is null.',
    );
  }
  if (nncpSubmittedAt !== null && nncpNoticeId === null) {
    throw new ComplianceReportingError(
      'INVALID_COMPLIANCE_INPUT',
      'nncpSubmittedAt requires a non-empty nncpNoticeId.',
    );
  }

  const releaseProductClass =
    params.incoming.releaseProductClass === undefined
      ? params.current.releaseProductClass
      : params.incoming.releaseProductClass;

  return {
    nncpNoticeId,
    nncpSubmittedAt,
    pcpDocumentStorageKey,
    pcpSha256Hash,
    releaseProductClass,
  };
}

export function computeMultiUnitPreviewContainerThcMg(params: {
  readonly lotStage: CannabisLotStage;
  readonly discreteUnits: number;
  readonly totalThcMg: bigint | null;
}): {
  readonly previewContainerTotalThcMg: bigint | null;
  readonly previewBasis: 'CEIL_PER_UNIT_ESTIMATE' | 'LOT_TOTAL_EXACT';
} {
  if (params.totalThcMg === null) {
    return {
      previewContainerTotalThcMg: null,
      previewBasis: 'LOT_TOTAL_EXACT',
    };
  }
  if (
    params.lotStage === 'PACKAGED_RETAIL_UNIT' &&
    params.discreteUnits > 1
  ) {
    const units = BigInt(params.discreteUnits);
    const ceilPerUnit = (params.totalThcMg + units - 1n) / units;
    return {
      previewContainerTotalThcMg: ceilPerUnit,
      previewBasis: 'CEIL_PER_UNIT_ESTIMATE',
    };
  }
  return {
    previewContainerTotalThcMg: params.totalThcMg,
    previewBasis: 'LOT_TOTAL_EXACT',
  };
}

// ============================================================================
// Exact String Formatters & Formula-Safe RFC-4180 CSV Serializers
// ============================================================================

export {
  formatBpsToPercentString,
  formatCadMinorToDollars,
  formatTenthGramsAsGrams,
};

const FORMULA_INJECTION_PREFIX_REGEX = /^[=+\-@\t\r]/;

export function escapeCsvCell(
  value: string,
  options?: { readonly isNumericOrSignedMass?: boolean },
): string {
  let sanitized = value;
  if (
    !options?.isNumericOrSignedMass &&
    sanitized.length > 0 &&
    FORMULA_INJECTION_PREFIX_REGEX.test(sanitized)
  ) {
    sanitized = `'${sanitized}`;
  }
  if (
    sanitized.includes('"') ||
    sanitized.includes(',') ||
    sanitized.includes('\n') ||
    sanitized.includes('\r') ||
    sanitized.trim() !== sanitized
  ) {
    return `"${sanitized.replace(/"/g, '""')}"`;
  }
  return sanitized;
}

export function serializeCtlsMonthlyCsv(params: {
  readonly organizationName: string;
  readonly healthCanadaLicenseNumber: string | null;
  readonly amendmentSequence: number;
  readonly reconciliation: CtlsMonthlyReconciliationResult;
}): string {
  const header = [
    'reportingPeriod',
    'organizationName',
    'healthCanadaLicenseNumber',
    'ctlsClass',
    'authoritativeUnit',
    'openingMassKg',
    'openingUnits',
    'additionsMassKg',
    'additionsUnits',
    'reductionsMassKg',
    'reductionsUnits',
    'expectedClosingMassKg',
    'expectedClosingUnits',
    'reportedClosingMassKg',
    'reportedClosingUnits',
    'varianceMassKg',
    'varianceUnits',
    'varianceBps',
    'companionMassVarianceBps',
    'closingVerificationStatus',
    'continuityVerified',
    'amendmentSequence',
  ].join(',');

  const lines = [header];
  for (const row of params.reconciliation.rows) {
    const cells = [
      escapeCsvCell(params.reconciliation.reportingPeriod),
      escapeCsvCell(params.organizationName),
      escapeCsvCell(params.healthCanadaLicenseNumber ?? ''),
      escapeCsvCell(row.ctlsClass),
      escapeCsvCell(row.authoritativeUnit),
      escapeCsvCell(formatTenthGramsAsKg(row.openingMassTenthGrams), {
        isNumericOrSignedMass: true,
      }),
      escapeCsvCell(String(row.openingDiscreteUnits), {
        isNumericOrSignedMass: true,
      }),
      escapeCsvCell(formatTenthGramsAsKg(row.additionsMassTenthGrams), {
        isNumericOrSignedMass: true,
      }),
      escapeCsvCell(String(row.additionsDiscreteUnits), {
        isNumericOrSignedMass: true,
      }),
      escapeCsvCell(formatTenthGramsAsKg(row.reductionsMassTenthGrams), {
        isNumericOrSignedMass: true,
      }),
      escapeCsvCell(String(row.reductionsDiscreteUnits), {
        isNumericOrSignedMass: true,
      }),
      escapeCsvCell(row.expectedClosingKg, { isNumericOrSignedMass: true }),
      escapeCsvCell(String(row.expectedClosingDiscreteUnits), {
        isNumericOrSignedMass: true,
      }),
      escapeCsvCell(row.reportedClosingKg ?? '', { isNumericOrSignedMass: true }),
      escapeCsvCell(
        row.reportedClosingDiscreteUnits !== null
          ? String(row.reportedClosingDiscreteUnits)
          : '',
        { isNumericOrSignedMass: true },
      ),
      escapeCsvCell(
        row.varianceMassTenthGrams !== null
          ? formatTenthGramsAsKg(row.varianceMassTenthGrams)
          : '',
        { isNumericOrSignedMass: true },
      ),
      escapeCsvCell(
        row.varianceDiscreteUnits !== null
          ? String(row.varianceDiscreteUnits)
          : '',
        { isNumericOrSignedMass: true },
      ),
      escapeCsvCell(row.varianceBps !== null ? String(row.varianceBps) : '', {
        isNumericOrSignedMass: true,
      }),
      escapeCsvCell(
        row.companionMassVarianceBps !== null
          ? String(row.companionMassVarianceBps)
          : '',
        { isNumericOrSignedMass: true },
      ),
      escapeCsvCell(row.closingVerificationStatus),
      escapeCsvCell(row.continuityVerified ? 'true' : 'false'),
      escapeCsvCell(String(params.amendmentSequence), {
        isNumericOrSignedMass: true,
      }),
    ];
    lines.push(cells.join(','));
  }

  return `${lines.join('\r\n')}\r\n`;
}

export function serializeCraB300MonthlyCsv(params: {
  readonly organizationName: string;
  readonly craBusinessNumberBn15: string | null;
  readonly amendmentSequence: number;
  readonly b300: CraB300MonthlyReturnResult;
}): string {
  const header = [
    'reportingPeriod',
    'organizationName',
    'craBusinessNumberBn15',
    'schedule',
    'unit',
    'opening',
    'additions',
    'dutiableRemovals',
    'nonDutiableReductions',
    'totalReductions',
    'expectedClosing',
    'reportedClosing',
    'priorPeriodClosingDrift',
    'closingDrift',
    'dutyRateCad',
    'federalExciseDutyCad',
    'verificationStatus',
    'zeroDriftVerified',
    'amendmentSequence',
  ].join(',');

  const formatBigIntLineValue = (
    schedule: 'FLOWERING_MATERIAL' | 'NON_FLOWERING_MATERIAL' | 'EXTRACT_TOTAL_THC',
    val: bigint | null,
  ): string => {
    if (val === null) {
      return '';
    }
    return schedule === 'EXTRACT_TOTAL_THC'
      ? val.toString()
      : formatTenthGramsAsGrams(val);
  };

  const formatBigIntLineRate = (
    schedule: 'FLOWERING_MATERIAL' | 'NON_FLOWERING_MATERIAL' | 'EXTRACT_TOTAL_THC',
    rateMinorPerStoredUnit: bigint,
  ): string => {
    if (schedule === 'EXTRACT_TOTAL_THC') {
      return formatCadMinorToDollars(rateMinorPerStoredUnit);
    }
    // 10 tenth-grams = 1 gram -> rate per gram = rateMinorPerTenthGram * 10
    return formatCadMinorToDollars(rateMinorPerStoredUnit * 10n);
  };

  const lines = [header];
  const bigIntLines = [
    params.b300.schedules.floweringMaterial,
    params.b300.schedules.nonFloweringMaterial,
    params.b300.schedules.extractTotalThc,
  ] as const;

  for (const line of bigIntLines) {
    const unit = line.schedule === 'EXTRACT_TOTAL_THC' ? 'mg_thc' : 'grams';
    lines.push(
      [
        escapeCsvCell(params.b300.reportingPeriod),
        escapeCsvCell(params.organizationName),
        escapeCsvCell(params.craBusinessNumberBn15 ?? ''),
        escapeCsvCell(line.schedule),
        escapeCsvCell(unit),
        escapeCsvCell(formatBigIntLineValue(line.schedule, line.opening), {
          isNumericOrSignedMass: true,
        }),
        escapeCsvCell(formatBigIntLineValue(line.schedule, line.additions), {
          isNumericOrSignedMass: true,
        }),
        escapeCsvCell(
          formatBigIntLineValue(line.schedule, line.dutiableRemovals),
          { isNumericOrSignedMass: true },
        ),
        escapeCsvCell(
          formatBigIntLineValue(line.schedule, line.nonDutiableReductions),
          { isNumericOrSignedMass: true },
        ),
        escapeCsvCell(
          formatBigIntLineValue(line.schedule, line.totalReductions),
          { isNumericOrSignedMass: true },
        ),
        escapeCsvCell(
          formatBigIntLineValue(line.schedule, line.expectedClosing),
          { isNumericOrSignedMass: true },
        ),
        escapeCsvCell(
          formatBigIntLineValue(line.schedule, line.reportedClosing),
          { isNumericOrSignedMass: true },
        ),
        escapeCsvCell(
          formatBigIntLineValue(line.schedule, line.priorPeriodClosingDrift),
          { isNumericOrSignedMass: true },
        ),
        escapeCsvCell(formatBigIntLineValue(line.schedule, line.closingDrift), {
          isNumericOrSignedMass: true,
        }),
        escapeCsvCell(
          formatBigIntLineRate(line.schedule, line.dutyRateCadMinorPerUnit),
          { isNumericOrSignedMass: true },
        ),
        escapeCsvCell(formatCadMinorToDollars(line.federalExciseDutyCadMinor), {
          isNumericOrSignedMass: true,
        }),
        escapeCsvCell(line.verificationStatus),
        escapeCsvCell(line.zeroDriftVerified ? 'true' : 'false'),
        escapeCsvCell(String(params.amendmentSequence), {
          isNumericOrSignedMass: true,
        }),
      ].join(','),
    );
  }

  const veg = params.b300.schedules.vegetativePlants;
  lines.push(
    [
      escapeCsvCell(params.b300.reportingPeriod),
      escapeCsvCell(params.organizationName),
      escapeCsvCell(params.craBusinessNumberBn15 ?? ''),
      escapeCsvCell(veg.schedule),
      escapeCsvCell('plants'),
      escapeCsvCell(String(veg.opening), { isNumericOrSignedMass: true }),
      escapeCsvCell(String(veg.additions), { isNumericOrSignedMass: true }),
      escapeCsvCell(String(veg.dutiableRemovals), {
        isNumericOrSignedMass: true,
      }),
      escapeCsvCell(String(veg.nonDutiableReductions), {
        isNumericOrSignedMass: true,
      }),
      escapeCsvCell(String(veg.totalReductions), {
        isNumericOrSignedMass: true,
      }),
      escapeCsvCell(String(veg.expectedClosing), {
        isNumericOrSignedMass: true,
      }),
      escapeCsvCell(
        veg.reportedClosing !== null ? String(veg.reportedClosing) : '',
        { isNumericOrSignedMass: true },
      ),
      escapeCsvCell(
        veg.priorPeriodClosingDrift !== null
          ? String(veg.priorPeriodClosingDrift)
          : '',
        { isNumericOrSignedMass: true },
      ),
      escapeCsvCell(veg.closingDrift !== null ? String(veg.closingDrift) : '', {
        isNumericOrSignedMass: true,
      }),
      escapeCsvCell('0.00', { isNumericOrSignedMass: true }),
      escapeCsvCell('0.00', { isNumericOrSignedMass: true }),
      escapeCsvCell(veg.verificationStatus),
      escapeCsvCell(veg.zeroDriftVerified ? 'true' : 'false'),
      escapeCsvCell(String(params.amendmentSequence), {
        isNumericOrSignedMass: true,
      }),
    ].join(','),
  );

  return `${lines.join('\r\n')}\r\n`;
}

// ============================================================================
// JSON-Safe DTOs for API & UI Payloads
// ============================================================================

export interface CtlsClassRowJson {
  readonly ctlsClass: CtlsReportingClass;
  readonly authoritativeUnit: 'DISCRETE_UNITS' | 'TENTH_GRAMS';
  readonly tracksCompanionMass: boolean;
  readonly openingMassTenthGrams: string;
  readonly openingDiscreteUnits: number;
  readonly additionsMassTenthGrams: string;
  readonly additionsDiscreteUnits: number;
  readonly reductionsMassTenthGrams: string;
  readonly reductionsDiscreteUnits: number;
  readonly expectedClosingMassTenthGrams: string;
  readonly expectedClosingDiscreteUnits: number;
  readonly expectedClosingKg: string;
  readonly reportedClosingMassTenthGrams: string | null;
  readonly reportedClosingDiscreteUnits: number | null;
  readonly reportedClosingKg: string | null;
  readonly varianceMassTenthGrams: string | null;
  readonly varianceDiscreteUnits: number | null;
  readonly varianceBps: number | null;
  readonly companionMassVarianceBps: number | null;
  readonly closingVerificationStatus: string;
  readonly continuityVerified: boolean;
}

export interface CtlsProjectionJson {
  readonly reportingPeriod: string;
  readonly toleranceBps: number;
  readonly rows: readonly CtlsClassRowJson[];
  readonly excludedCultivationWasteEventCount: number;
  readonly excludedCultivationWasteEventIds: readonly string[];
  readonly unverifiedClasses: readonly CtlsReportingClass[];
  readonly violatingClasses: readonly CtlsReportingClass[];
  readonly continuityCompliant: boolean;
  readonly blockingCodes: readonly string[];
}

export interface CraB300LineJson {
  readonly schedule: string;
  readonly opening: string;
  readonly additions: string;
  readonly dutiableRemovals: string;
  readonly nonDutiableReductions: string;
  readonly totalReductions: string;
  readonly expectedClosing: string;
  readonly reportedClosing: string | null;
  readonly priorPeriodClosingDrift: string | null;
  readonly closingDrift: string | null;
  readonly dutyRateCadMinorPerUnit: string;
  readonly federalExciseDutyCadMinor: string;
  readonly verificationStatus: string;
  readonly zeroDriftVerified: boolean;
}

export interface CraB300ProjectionJson {
  readonly reportingPeriod: string;
  readonly schedules: {
    readonly floweringMaterial: CraB300LineJson;
    readonly nonFloweringMaterial: CraB300LineJson;
    readonly vegetativePlants: CraB300LineJson;
    readonly extractTotalThc: CraB300LineJson;
  };
  readonly dutyBreakdownCadMinor: {
    readonly floweringDutyCadMinor: string;
    readonly nonFloweringDutyCadMinor: string;
    readonly extractThcDutyCadMinor: string;
    readonly totalFederalExciseDutyCadMinor: string;
  };
  readonly excludedCultivationWasteEventCount: number;
  readonly driftSchedules: readonly string[];
  readonly unverifiedSchedules: readonly string[];
  readonly zeroDriftVerified: boolean;
  readonly blockingCodes: readonly string[];
}

export interface FilingReceiptJson {
  readonly auditLogId: string;
  readonly reportKind: 'CTLS' | 'B300';
  readonly reportingPeriod: string;
  readonly amendmentSequence: number;
  readonly amendsAuditLogId: string | null;
  readonly amendmentReasonNote: string | null;
  readonly csvSha256Hash: string;
  readonly exportedAt: string;
  readonly exportedByUserId: string;
}

export interface PriorLedgerDiscrepancyJson {
  readonly ctlsClass: CtlsReportingClass;
  readonly expectedMassTenthGrams: string;
  readonly actualMassTenthGrams: string;
  readonly expectedDiscreteUnits: number;
  readonly actualDiscreteUnits: number;
}

export interface MonthlyCompliancePreviewResult {
  readonly accessMode: 'FULL' | 'SUMMARY_ONLY';
  readonly organizationId: string;
  readonly organizationName: string;
  readonly healthCanadaLicenseNumber: string | null;
  readonly craBusinessNumberBn15: string | null;
  readonly reportingPeriod: string;
  readonly previousReportingPeriod: string;
  readonly priorPeriodGapDetected: boolean;
  readonly latestPriorCtlsPeriod: string | null;
  readonly latestPriorB300Period: string | null;
  readonly priorLedgerIntegrity: {
    readonly verified: boolean;
    readonly discrepancies: readonly PriorLedgerDiscrepancyJson[];
  };
  readonly bookLedgerOpeningByClass: Record<
    CtlsReportingClass,
    CtlsClassQuantityJson
  > | null;
  readonly ctlsOpeningByClass: Record<
    CtlsReportingClass,
    CtlsClassQuantityJson
  > | null;
  readonly priorCtlsFilingReceipt: FilingReceiptJson | null;
  readonly currentCtlsFilingReceipt: FilingReceiptJson | null;
  readonly priorB300FilingReceipt: FilingReceiptJson | null;
  readonly currentB300FilingReceipt: FilingReceiptJson | null;
  readonly ctls: CtlsProjectionJson;
  readonly b300: CraB300ProjectionJson;
  readonly liveLotBalances: {
    readonly ctlsByClass: Record<CtlsReportingClass, CtlsClassQuantityJson>;
    readonly b300: CraB300BalancesJson;
  } | null;
}

export interface ExportCtlsMonthlyResult {
  readonly replayed: boolean;
  readonly format: 'csv' | 'json';
  readonly filingReceipt: FilingReceiptJson;
  readonly ctls: CtlsProjectionJson;
  readonly csvContent: string;
  readonly fileName: string;
}

export interface ExportCraB300MonthlyResult {
  readonly replayed: boolean;
  readonly format: 'csv' | 'json';
  readonly filingReceipt: FilingReceiptJson;
  readonly b300: CraB300ProjectionJson;
  readonly csvContent: string;
  readonly fileName: string;
}

export interface LabCoaRecordSummary {
  readonly id: string;
  readonly organizationId: string;
  readonly cannabisLotId: string;
  readonly coaStorageKey: string;
  readonly coaSha256Hash: string | null;
  readonly coaCertificateNumber: string;
  readonly labName: string;
  readonly thcPctBps: number | null;
  readonly terpenePctBps: number | null;
  readonly moisturePctBps: number | null;
  readonly microbialPass: boolean | null;
  readonly heavyMetalsPass: boolean | null;
  readonly pesticidesPass: boolean | null;
  readonly testedAt: string;
  readonly recordedByUserId: string;
  readonly createdAt: string;
}

export interface ReleaseChecklistSummary {
  readonly allowed: boolean;
  readonly productClass: CannabisReleaseProductClass | null;
  readonly productClassRequired: boolean;
  readonly nncpExemptUnderS244: boolean;
  readonly nncpRequired: boolean;
  readonly nncpElapsedDays: number | null;
  readonly nncpWaitSatisfied: boolean;
  readonly pcpRequired: boolean;
  readonly pcpSatisfied: boolean;
  readonly extractNonDiscreteThcCapApplies: boolean;
  readonly maxContainerThcMg: string;
  readonly containerTotalThcMg: string | null;
  readonly containerThcPreviewBasis:
    | 'CEIL_PER_UNIT_ESTIMATE'
    | 'LOT_TOTAL_EXACT';
  readonly coaAssessment: LabCoaAssessment;
  readonly blockingCodes: readonly string[];
  readonly warnings: readonly string[];
}

export interface ComplianceLotOverviewSummary {
  readonly id: string;
  readonly organizationId: string;
  readonly lotBarcode: string;
  readonly strainName: string;
  readonly lotStage: CannabisLotStage;
  readonly pathogenStatus: CannabisPathogenStatus;
  readonly trackingUnit: CannabisTrackingUnit;
  readonly discreteUnits: number;
  readonly netMassTenthGrams: string;
  readonly netMassKg: string;
  readonly flowerMassTenthGrams: string;
  readonly nonFlowerMassTenthGrams: string;
  readonly totalThcMg: string | null;
  readonly roomCode: string | null;
  readonly establishedCtlsCategory: CtlsReportingClass;
  readonly isCtlsCategoryEventEstablished: boolean;
  readonly complianceHold: boolean;
  readonly labCoaStorageKey: string | null;
  readonly nncpNoticeId: string | null;
  readonly nncpSubmittedAt: string | null;
  readonly pcpDocumentStorageKey: string | null;
  readonly pcpSha256Hash: string | null;
  readonly releaseProductClass: CannabisReleaseProductClass | null;
  readonly qapReleasedAt: string | null;
  readonly qapReleasedByUserId: string | null;
  readonly version: number;
  readonly latestCoa: LabCoaRecordSummary | null;
  readonly coaHistory: readonly LabCoaRecordSummary[];
  readonly releaseChecklist: ReleaseChecklistSummary;
}

export interface ComplianceLotsOverviewResult {
  readonly organizationId: string;
  readonly organizationName: string;
  readonly extractNonDiscreteContainerMaxThcMg: string;
  readonly lots: readonly ComplianceLotOverviewSummary[];
}

export interface UploadComplianceDocumentResult {
  readonly storageKey: string;
  readonly sha256Hash: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly documentType: 'coa' | 'pcp';
}

export interface EvidencePresignedUrlResult {
  readonly lotId: string;
  readonly documentType: 'coa' | 'pcp';
  readonly coaRecordId: string | null;
  readonly storageKey: string;
  readonly presignedUrl: string;
  readonly expiresInSeconds: number;
}

export interface RecordLabCoaResult {
  readonly replayed: boolean;
  readonly lot: ComplianceLotOverviewSummary;
  readonly coaRecord: LabCoaRecordSummary;
  readonly holdTriggeredByFailedPanel: boolean;
  readonly qapReleaseRevoked: boolean;
}

export interface UpdateRegulatoryMetadataResult {
  readonly replayed: boolean;
  readonly lot: ComplianceLotOverviewSummary;
}

export interface SetComplianceHoldResult {
  readonly replayed: boolean;
  readonly lot: ComplianceLotOverviewSummary;
  readonly wasPostReleaseRecall: boolean;
}

export interface ReleaseLotResult {
  readonly replayed: boolean;
  readonly lot: ComplianceLotOverviewSummary;
}

export function serializeCtlsProjection(
  res: CtlsMonthlyReconciliationResult,
): CtlsProjectionJson {
  return {
    reportingPeriod: res.reportingPeriod,
    toleranceBps: res.toleranceBps,
    rows: res.rows.map((r) => ({
      ctlsClass: r.ctlsClass,
      authoritativeUnit: r.authoritativeUnit,
      tracksCompanionMass: r.tracksCompanionMass,
      openingMassTenthGrams: r.openingMassTenthGrams.toString(),
      openingDiscreteUnits: r.openingDiscreteUnits,
      additionsMassTenthGrams: r.additionsMassTenthGrams.toString(),
      additionsDiscreteUnits: r.additionsDiscreteUnits,
      reductionsMassTenthGrams: r.reductionsMassTenthGrams.toString(),
      reductionsDiscreteUnits: r.reductionsDiscreteUnits,
      expectedClosingMassTenthGrams: r.expectedClosingMassTenthGrams.toString(),
      expectedClosingDiscreteUnits: r.expectedClosingDiscreteUnits,
      expectedClosingKg: r.expectedClosingKg,
      reportedClosingMassTenthGrams:
        r.reportedClosingMassTenthGrams !== null
          ? r.reportedClosingMassTenthGrams.toString()
          : null,
      reportedClosingDiscreteUnits: r.reportedClosingDiscreteUnits,
      reportedClosingKg: r.reportedClosingKg,
      varianceMassTenthGrams:
        r.varianceMassTenthGrams !== null
          ? r.varianceMassTenthGrams.toString()
          : null,
      varianceDiscreteUnits: r.varianceDiscreteUnits,
      varianceBps: r.varianceBps,
      companionMassVarianceBps: r.companionMassVarianceBps,
      closingVerificationStatus: r.closingVerificationStatus,
      continuityVerified: r.continuityVerified,
    })),
    excludedCultivationWasteEventCount: res.excludedCultivationWasteEventCount,
    excludedCultivationWasteEventIds: res.excludedCultivationWasteEventIds,
    unverifiedClasses: res.unverifiedClasses,
    violatingClasses: res.violatingClasses,
    continuityCompliant: res.continuityCompliant,
    blockingCodes: res.blockingCodes,
  };
}

export function serializeCraB300Projection(
  res: CraB300MonthlyReturnResult,
): CraB300ProjectionJson {
  const serializeBigIntLine = (
    line: CraB300MonthlyReturnResult['schedules']['floweringMaterial'],
  ): CraB300LineJson => ({
    schedule: line.schedule,
    opening: line.opening.toString(),
    additions: line.additions.toString(),
    dutiableRemovals: line.dutiableRemovals.toString(),
    nonDutiableReductions: line.nonDutiableReductions.toString(),
    totalReductions: line.totalReductions.toString(),
    expectedClosing: line.expectedClosing.toString(),
    reportedClosing:
      line.reportedClosing !== null ? line.reportedClosing.toString() : null,
    priorPeriodClosingDrift:
      line.priorPeriodClosingDrift !== null
        ? line.priorPeriodClosingDrift.toString()
        : null,
    closingDrift:
      line.closingDrift !== null ? line.closingDrift.toString() : null,
    dutyRateCadMinorPerUnit: line.dutyRateCadMinorPerUnit.toString(),
    federalExciseDutyCadMinor: line.federalExciseDutyCadMinor.toString(),
    verificationStatus: line.verificationStatus,
    zeroDriftVerified: line.zeroDriftVerified,
  });

  const veg = res.schedules.vegetativePlants;
  return {
    reportingPeriod: res.reportingPeriod,
    schedules: {
      floweringMaterial: serializeBigIntLine(res.schedules.floweringMaterial),
      nonFloweringMaterial: serializeBigIntLine(
        res.schedules.nonFloweringMaterial,
      ),
      vegetativePlants: {
        schedule: veg.schedule,
        opening: String(veg.opening),
        additions: String(veg.additions),
        dutiableRemovals: String(veg.dutiableRemovals),
        nonDutiableReductions: String(veg.nonDutiableReductions),
        totalReductions: String(veg.totalReductions),
        expectedClosing: String(veg.expectedClosing),
        reportedClosing:
          veg.reportedClosing !== null ? String(veg.reportedClosing) : null,
        priorPeriodClosingDrift:
          veg.priorPeriodClosingDrift !== null
            ? String(veg.priorPeriodClosingDrift)
            : null,
        closingDrift:
          veg.closingDrift !== null ? String(veg.closingDrift) : null,
        dutyRateCadMinorPerUnit: '0',
        federalExciseDutyCadMinor: '0',
        verificationStatus: veg.verificationStatus,
        zeroDriftVerified: veg.zeroDriftVerified,
      },
      extractTotalThc: serializeBigIntLine(res.schedules.extractTotalThc),
    },
    dutyBreakdownCadMinor: {
      floweringDutyCadMinor:
        res.dutyBreakdownCadMinor.floweringDutyCadMinor.toString(),
      nonFloweringDutyCadMinor:
        res.dutyBreakdownCadMinor.nonFloweringDutyCadMinor.toString(),
      extractThcDutyCadMinor:
        res.dutyBreakdownCadMinor.extractThcDutyCadMinor.toString(),
      totalFederalExciseDutyCadMinor:
        res.dutyBreakdownCadMinor.totalFederalExciseDutyCadMinor.toString(),
    },
    excludedCultivationWasteEventCount: res.excludedCultivationWasteEventCount,
    driftSchedules: res.driftSchedules,
    unverifiedSchedules: res.unverifiedSchedules,
    zeroDriftVerified: res.zeroDriftVerified,
    blockingCodes: res.blockingCodes,
  };
}

export function mapLabCoaRecordToSummary(
  rec: LabCoaRecordEntity,
): LabCoaRecordSummary {
  return {
    id: rec.id,
    organizationId: rec.organizationId,
    cannabisLotId: rec.cannabisLotId,
    coaStorageKey: rec.coaStorageKey,
    coaSha256Hash: rec.coaSha256Hash,
    coaCertificateNumber: rec.coaCertificateNumber,
    labName: rec.labName,
    thcPctBps: rec.thcPctBps,
    terpenePctBps: rec.terpenePctBps,
    moisturePctBps: rec.moisturePctBps,
    microbialPass: rec.microbialPass,
    heavyMetalsPass: rec.heavyMetalsPass,
    pesticidesPass: rec.pesticidesPass,
    testedAt: rec.testedAt.toISOString(),
    recordedByUserId: rec.recordedByUserId,
    createdAt: rec.createdAt.toISOString(),
  };
}

export function toCtlsEventInputs(
  events: readonly ComplianceCanonicalEventRecord[],
): CtlsInventoryEventInput[] {
  return events.map((ev) => ({
    eventId: ev.id,
    organizationId: ev.organizationId,
    eventType: ev.eventType,
    ctlsReportingCategory: ev.ctlsReportingCategory,
    netMassTenthGrams: ev.netMassTenthGrams,
    discreteUnits: ev.discreteUnits,
    destructionLogId: ev.destructionLogId,
    destructionStream: ev.destructionStream,
    occurredAt: ev.occurredAt,
  }));
}

export function toCraB300EventInputs(
  events: readonly ComplianceCanonicalEventRecord[],
): CraB300InventoryEventInput[] {
  return events.map((ev) => ({
    eventId: ev.id,
    organizationId: ev.organizationId,
    eventType: ev.eventType,
    ctlsReportingCategory: ev.ctlsReportingCategory,
    flowerMassTenthGrams: ev.flowerMassTenthGrams,
    nonFlowerMassTenthGrams: ev.nonFlowerMassTenthGrams,
    discreteUnits: ev.discreteUnits,
    totalThcMg: ev.totalThcMg,
    destructionStream: ev.destructionStream,
    occurredAt: ev.occurredAt,
  }));
}

export function toFilingReceiptJson(
  receipt: StoredCtlsFilingReceipt | StoredCraB300FilingReceipt,
): FilingReceiptJson {
  return {
    auditLogId: receipt.auditLogId,
    reportKind: receipt.reportKind,
    reportingPeriod: receipt.reportingPeriod,
    amendmentSequence: receipt.amendmentSequence,
    amendsAuditLogId: receipt.amendsAuditLogId,
    amendmentReasonNote: receipt.amendmentReasonNote,
    csvSha256Hash: receipt.csvSha256Hash,
    exportedAt: receipt.exportedAt,
    exportedByUserId: receipt.exportedByUserId,
  };
}

// ============================================================================
// Repository & Transaction Ports
// ============================================================================

export interface OrganizationComplianceRecord {
  readonly organizationId: string;
  readonly name: string;
  readonly healthCanadaLicenseNumber: string | null;
  readonly craBusinessNumberBn15: string | null;
  readonly policyConfigJson: unknown;
}

export interface CreateLabCoaRecordInput {
  readonly id: string;
  readonly organizationId: string;
  readonly cannabisLotId: string;
  readonly coaStorageKey: string;
  readonly coaSha256Hash: string | null;
  readonly coaCertificateNumber: string;
  readonly labName: string;
  readonly thcPctBps: number | null;
  readonly terpenePctBps: number | null;
  readonly moisturePctBps: number | null;
  readonly microbialPass: boolean | null;
  readonly heavyMetalsPass: boolean | null;
  readonly pesticidesPass: boolean | null;
  readonly testedAt: Date;
  readonly recordedByUserId: string;
  readonly createdAt: Date;
}

export interface CreateAuditLogReceiptInput {
  readonly id: string;
  readonly organizationId: string;
  readonly actorUserId: string;
  readonly entityType: string;
  readonly entityId: string;
  readonly action: string;
  readonly previousState: Record<string, unknown> | null;
  readonly nextState: Record<string, unknown>;
  readonly createdAt: Date;
}

export interface ComplianceReportingTx {
  acquireExportAdvisoryLock(
    organizationId: string,
    reportKind: 'CTLS' | 'B300',
  ): Promise<void>;

  readOrganizationRecord(
    organizationId: string,
  ): Promise<OrganizationComplianceRecord | null>;

  findCommandReceipt(
    organizationId: string,
    receiptAuditId: string,
  ): Promise<StoredIssue25CommandReceipt | null>;

  listCanonicalEventsBefore(
    organizationId: string,
    endExclusiveUtc: Date,
  ): Promise<readonly ComplianceCanonicalEventRecord[]>;

  listCanonicalEventsForLots(
    organizationId: string,
    lotIds: readonly string[],
  ): Promise<readonly ComplianceCanonicalEventRecord[]>;

  listFilingReceiptsForPeriod(
    organizationId: string,
    action:
      | typeof COMPLIANCE_REPORTING_AUDIT_ACTIONS.CTLS_EXPORTED
      | typeof COMPLIANCE_REPORTING_AUDIT_ACTIONS.CRA_B300_EXPORTED,
    reportingPeriod: string,
  ): Promise<
    readonly { readonly auditLogId: string; readonly nextState: unknown }[]
  >;

  findLatestFiledPeriodBefore(
    organizationId: string,
    action:
      | typeof COMPLIANCE_REPORTING_AUDIT_ACTIONS.CTLS_EXPORTED
      | typeof COMPLIANCE_REPORTING_AUDIT_ACTIONS.CRA_B300_EXPORTED,
    beforePeriod: string,
  ): Promise<string | null>;

  findLatestFiledPeriodAfter(
    organizationId: string,
    action:
      | typeof COMPLIANCE_REPORTING_AUDIT_ACTIONS.CTLS_EXPORTED
      | typeof COMPLIANCE_REPORTING_AUDIT_ACTIONS.CRA_B300_EXPORTED,
    afterPeriod: string,
  ): Promise<string | null>;

  listLots(organizationId: string): Promise<readonly ComplianceLotRecord[]>;

  findLotById(
    organizationId: string,
    lotId: string,
  ): Promise<ComplianceLotRecord | null>;

  lockLotForUpdate(
    organizationId: string,
    lookup: { readonly lotId?: string; readonly lotBarcode?: string },
  ): Promise<ComplianceLotRecord | null>;

  listLabCoaRecordsForOrganization(
    organizationId: string,
  ): Promise<readonly LabCoaRecordEntity[]>;

  listLabCoaRecordsForLot(
    organizationId: string,
    cannabisLotId: string,
  ): Promise<readonly LabCoaRecordEntity[]>;

  findLabCoaByIdForLot(params: {
    readonly organizationId: string;
    readonly cannabisLotId: string;
    readonly coaRecordId: string;
  }): Promise<LabCoaRecordEntity | null>;

  createLabCoaRecord(
    input: CreateLabCoaRecordInput,
  ): Promise<LabCoaRecordEntity>;

  updateLotComplianceFields(input: {
    readonly organizationId: string;
    readonly lotId: string;
    readonly expectedVersion: number;
    readonly labCoaStorageKey?: string | null;
    readonly nncpNoticeId?: string | null;
    readonly nncpSubmittedAt?: Date | null;
    readonly pcpDocumentStorageKey?: string | null;
    readonly pcpSha256Hash?: string | null;
    readonly releaseProductClass?: CannabisReleaseProductClass | null;
    readonly complianceHold?: boolean;
    readonly qapReleasedAt?: Date | null;
    readonly qapReleasedByUserId?: string | null;
  }): Promise<ComplianceLotRecord>;

  createAuditLog(input: CreateAuditLogReceiptInput): Promise<{ readonly id: string }>;
}

export interface ComplianceReportingRepository {
  withTenantTransaction<T>(
    ctx: TenantExecutionContext,
    fn: (tx: ComplianceReportingTx) => Promise<T>,
  ): Promise<T>;
}
