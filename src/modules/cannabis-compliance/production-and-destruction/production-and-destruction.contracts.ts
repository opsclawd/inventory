import { createHash } from 'node:crypto';
import type {
  CannabisDestructionStream,
  CannabisLotStage,
  CannabisProductionRunStatus,
  CannabisRunType,
  CannabisTrackingUnit,
  CanonicalCannabisEventType,
  LocationOperationalStatus,
  OrganizationType,
  UserRole,
} from '@prisma/client';
import { z } from 'zod';
import { DomainRuleError } from '@/core/domain';
import {
  CANNABIS_DESTRUCTION_STREAMS,
  CTLS_REPORTING_CLASSES,
  type CtlsReportingClass,
  formatTenthGramsAsKg,
  TENTH_GRAMS_PER_KG,
} from '@/core/domain/cannabis';
import type { TenantExecutionContext } from '@/infrastructure/db/tenant-transaction';
import { resolveLotRoomCode } from '@/modules/cannabis-compliance/propagation';
import { isValidUuid } from '@/modules/shared-ops/auth/auth.contracts';
import type { ZoningLocationSnapshot } from '@/modules/shared-ops/locations-qr/location-zoning.service';

export const PRODUCTION_AND_DESTRUCTION_RECEIPT_SCHEMA_VERSION = 1 as const;

/**
 * Fixed RFC-4122 namespace UUID exclusively for Issue #24 (FR-CAN-02 & FR-CAN-03)
 * command receipts stored in `shared.AuditLog.id`.
 */
export const ISSUE24_COMMAND_RECEIPT_NAMESPACE =
  '24b8d2c1-7f3a-4e9c-8b1d-2e4f6a8c0d1e' as const;

export const COMPENSATING_REASON_MIN_LENGTH = 10 as const;
export const MAX_DESTRUCTION_ATTESTATION_LENGTH = 1000 as const;
export const MAX_DESTRUCTION_EVIDENCE_BYTES = 10 * 1024 * 1024;
export const MAX_DESTRUCTION_MULTIPART_METADATA_BYTES = 32 * 1024;

export const ALLOWED_DESTRUCTION_EVIDENCE_MIME_TYPES: ReadonlySet<string> =
  new Set([
    'image/jpeg',
    'image/png',
    'image/webp',
    'application/pdf',
  ]);

export const CANNABIS_RUN_TYPES = [
  'DRYING_CURING',
  'SOLVENTLESS_ICE_WATER_HASH',
  'ROSIN_PRESSING',
  'INFUSED_PREROLL_ASSEMBLY',
  'PACKAGING_LABELLING',
] as const satisfies readonly CannabisRunType[];

export const PLANT_TRACKED_LOT_STAGES: readonly CannabisLotStage[] = [
  'MOTHER_PLANT',
  'CLONE_TRAY',
  'VEGETATIVE_BATCH',
] as const;

export const HARVEST_INTAKE_ALLOWED_STAGES = [
  'FRESH_HARVEST',
  'DRIED_FLOWER',
  'TRIM_BIOMASS',
  'BUBBLE_HASH_INTERMEDIATE',
  'LIVE_ROSIN_EXTRACT',
  'CRUDE_EXTRACT',
  'DISTILLATE_OR_ISOLATE',
  'PACKAGED_RETAIL_UNIT',
] as const satisfies readonly CannabisLotStage[];

export const RUN_OUTPUT_ALLOWED_STAGES = [
  'FRESH_HARVEST',
  'DRIED_FLOWER',
  'TRIM_BIOMASS',
  'BUBBLE_HASH_INTERMEDIATE',
  'LIVE_ROSIN_EXTRACT',
  'CRUDE_EXTRACT',
  'DISTILLATE_OR_ISOLATE',
  'PACKAGED_RETAIL_UNIT',
] as const satisfies readonly CannabisLotStage[];

export const EXTRACT_LOT_STAGES: ReadonlySet<CannabisLotStage> = new Set([
  'BUBBLE_HASH_INTERMEDIATE',
  'LIVE_ROSIN_EXTRACT',
  'CRUDE_EXTRACT',
  'DISTILLATE_OR_ISOLATE',
]);

export const PRODUCTION_AND_DESTRUCTION_AUDIT_ACTIONS = {
  HARVEST_INTAKE: 'CANNABIS_HARVEST_INTAKE_RECORDED',
  CREATE_RUN: 'CANNABIS_PRODUCTION_RUN_CREATED',
  START_RUN: 'CANNABIS_PRODUCTION_RUN_STARTED',
  UPSERT_INPUT: 'CANNABIS_PRODUCTION_RUN_INPUT_UPSERTED',
  REMOVE_INPUT: 'CANNABIS_PRODUCTION_RUN_INPUT_REMOVED',
  UPSERT_OUTPUT: 'CANNABIS_PRODUCTION_RUN_OUTPUT_UPSERTED',
  REMOVE_OUTPUT: 'CANNABIS_PRODUCTION_RUN_OUTPUT_REMOVED',
  VOID_RUN: 'CANNABIS_PRODUCTION_RUN_VOIDED',
  FINALIZE_RUN: 'CANNABIS_PRODUCTION_RUN_FINALIZED',
  CANONICAL_EVENT_REVERSED: 'CANNABIS_CANONICAL_EVENT_REVERSED',
  REVERSAL_RUN_CREATED: 'CANNABIS_REVERSAL_RUN_CREATED',
  DESTRUCTION_RECORDED: 'CANNABIS_DESTRUCTION_RECORDED',
} as const;

export type ProductionAndDestructionCommandAction =
  | 'record-harvest-intake'
  | 'create-run'
  | 'start-run'
  | 'upsert-input'
  | 'remove-input'
  | 'upsert-output'
  | 'remove-output'
  | 'void-run'
  | 'finalize-run'
  | 'record-compensating-correction'
  | 'record-destruction';

export type ProductionAndDestructionErrorCode =
  | 'INVALID_PRODUCTION_INPUT'
  | 'INVALID_DESTRUCTION_INPUT'
  | 'ENTITY_NOT_FOUND'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'LOT_BARCODE_CONFLICT'
  | 'RUN_NUMBER_CONFLICT'
  | 'CONCURRENCY_CONFLICT'
  | 'PAYLOAD_TOO_LARGE'
  | 'CTLS_CATEGORY_MISMATCH'
  | 'B300_SUBBALANCE_REQUIRED'
  | 'B300_THC_DELTA_REQUIRED'
  | 'B300_ORPHAN_SUBBALANCE'
  | 'INSUFFICIENT_LOT_SUBBALANCE'
  | 'INVALID_DESTRUCTION_STREAM_FOR_LOT_STAGE'
  | 'DESTRUCTION_DISCRETE_UNITS_REQUIRED'
  | 'INVALID_WITNESS_USER'
  | 'COMPENSATING_REASON_REQUIRED'
  | 'INVALID_REVERSAL_TARGET'
  | 'PRODUCTION_INTEGRITY_ERROR';

export type ProductionAndDestructionErrorStatus = 400 | 404 | 409 | 413 | 422 | 500;

const ERROR_STATUS_BY_CODE: Readonly<
  Record<ProductionAndDestructionErrorCode, ProductionAndDestructionErrorStatus>
> = {
  INVALID_PRODUCTION_INPUT: 400,
  INVALID_DESTRUCTION_INPUT: 400,
  ENTITY_NOT_FOUND: 404,
  IDEMPOTENCY_KEY_REUSED: 409,
  LOT_BARCODE_CONFLICT: 409,
  RUN_NUMBER_CONFLICT: 409,
  CONCURRENCY_CONFLICT: 409,
  PAYLOAD_TOO_LARGE: 413,
  CTLS_CATEGORY_MISMATCH: 422,
  B300_SUBBALANCE_REQUIRED: 422,
  B300_THC_DELTA_REQUIRED: 422,
  B300_ORPHAN_SUBBALANCE: 422,
  INSUFFICIENT_LOT_SUBBALANCE: 422,
  INVALID_DESTRUCTION_STREAM_FOR_LOT_STAGE: 422,
  DESTRUCTION_DISCRETE_UNITS_REQUIRED: 422,
  INVALID_WITNESS_USER: 422,
  COMPENSATING_REASON_REQUIRED: 422,
  INVALID_REVERSAL_TARGET: 422,
  PRODUCTION_INTEGRITY_ERROR: 500,
};

/**
 * Typed fail-closed application error for FR-CAN-02 production runs and
 * FR-CAN-03 post-2025 3-stream cannabis destruction workflows.
 */
export class ProductionAndDestructionError extends Error {
  public readonly code: ProductionAndDestructionErrorCode;
  public readonly status: ProductionAndDestructionErrorStatus;
  public readonly details?: Readonly<Record<string, unknown>>;

  public constructor(
    code: ProductionAndDestructionErrorCode,
    message: string,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = 'ProductionAndDestructionError';
    this.code = code;
    this.status = ERROR_STATUS_BY_CODE[code];
    this.details = details;
  }
}

export type ExactBigIntInput = bigint | number | string;

export function parseExactBigInt(
  value: unknown,
  fieldName: string,
): bigint {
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
  { message: 'Must be an exact integer (bigint, safe integer, or integer string).' },
);

const nonNegativeBigIntInputSchema = exactBigIntSchema.refine(
  (value) => parseExactBigInt(value, 'quantity') >= 0n,
  { message: 'Quantity must be non-negative (>= 0).' },
);

const positiveBigIntInputSchema = exactBigIntSchema.refine(
  (value) => parseExactBigInt(value, 'quantity') > 0n,
  { message: 'Quantity must be strictly positive (> 0).' },
);

const OptionalRoomCodeSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .optional();

export const RecordHarvestIntakeCommandSchema = z
  .object({
    action: z.literal('record-harvest-intake').optional(),
    idempotencyKey: z.string().uuid(),
    strainId: z.string().uuid(),
    parentLotId: z.string().uuid().optional(),
    lotBarcode: z.string().trim().min(3).max(64).optional(),
    lotStage: z.enum(HARVEST_INTAKE_ALLOWED_STAGES),
    storageLocationId: z.string().uuid().optional(),
    locationBarcode: z.string().trim().min(1).max(128).optional(),
    roomCode: OptionalRoomCodeSchema,
    harvestedAt: z.string().nullable().optional(),
    netMassTenthGrams: positiveBigIntInputSchema,
    flowerMassTenthGrams: nonNegativeBigIntInputSchema.optional(),
    nonFlowerMassTenthGrams: nonNegativeBigIntInputSchema.optional(),
    totalThcMg: nonNegativeBigIntInputSchema.nullable().optional(),
    discreteUnits: z.number().int().min(0).optional(),
    isGrownOnSite: z.boolean().optional(),
    ctlsReportingCategory: z.enum(CTLS_REPORTING_CLASSES).optional(),
    reasonNote: z.string().trim().max(500).optional(),
  })
  .strict();

export type RecordHarvestIntakeCommand = z.infer<
  typeof RecordHarvestIntakeCommandSchema
>;

/**
 * Create-run schema strictly omits `reversesProductionRunId` so reversal runs
 * can ONLY be created via `recordCompensatingCorrection` under QAP/CFO `aal2`.
 */
export const CreateProductionRunCommandSchema = z
  .object({
    action: z.literal('create-run').optional(),
    idempotencyKey: z.string().uuid(),
    runNumber: z.string().trim().min(3).max(64).optional(),
    runType: z.enum(CANNABIS_RUN_TYPES),
    startedAt: z.string().nullable().optional(),
  })
  .strict();

export type CreateProductionRunCommand = z.infer<
  typeof CreateProductionRunCommandSchema
>;

export const StartProductionRunCommandSchema = z
  .object({
    action: z.literal('start-run').optional(),
    idempotencyKey: z.string().uuid(),
    productionRunId: z.string().uuid(),
    startedAt: z.string().nullable().optional(),
  })
  .strict();

export type StartProductionRunCommand = z.infer<
  typeof StartProductionRunCommandSchema
>;

export const UpsertRunInputCommandSchema = z
  .object({
    action: z.literal('upsert-input').optional(),
    idempotencyKey: z.string().uuid(),
    productionRunId: z.string().uuid(),
    sourceLotId: z.string().uuid().optional(),
    sourceLotBarcode: z.string().trim().min(1).max(64).optional(),
    consumedMassTenthGrams: positiveBigIntInputSchema,
    consumedFlowerMassTenthGrams: nonNegativeBigIntInputSchema.optional(),
    consumedNonFlowerMassTenthGrams: nonNegativeBigIntInputSchema.optional(),
    consumedDiscreteUnits: z.number().int().min(0).optional(),
    consumedTotalThcMg: nonNegativeBigIntInputSchema.nullable().optional(),
  })
  .strict();

export type UpsertRunInputCommand = z.infer<typeof UpsertRunInputCommandSchema>;

export const RemoveRunInputCommandSchema = z
  .object({
    action: z.literal('remove-input').optional(),
    idempotencyKey: z.string().uuid(),
    productionRunId: z.string().uuid(),
    sourceLotId: z.string().uuid(),
  })
  .strict();

export type RemoveRunInputCommand = z.infer<typeof RemoveRunInputCommandSchema>;

export const NewOutputLotSpecSchema = z
  .object({
    strainId: z.string().uuid(),
    lotStage: z.enum(RUN_OUTPUT_ALLOWED_STAGES),
    lotBarcode: z.string().trim().min(3).max(64).optional(),
    storageLocationId: z.string().uuid().optional(),
    locationBarcode: z.string().trim().min(1).max(128).optional(),
    roomCode: z.string().trim().min(1).max(64).nullable().optional(),
    nncpNoticeId: z.string().trim().min(1).max(128).nullable().optional(),
  })
  .strict();

export type NewOutputLotSpec = z.infer<typeof NewOutputLotSpecSchema>;

export const UpsertRunOutputCommandSchema = z
  .object({
    action: z.literal('upsert-output').optional(),
    idempotencyKey: z.string().uuid(),
    productionRunId: z.string().uuid(),
    outputLotId: z.string().uuid().optional(),
    outputLotBarcode: z.string().trim().min(1).max(64).optional(),
    newOutputLot: NewOutputLotSpecSchema.optional(),
    yieldedMassTenthGrams: nonNegativeBigIntInputSchema,
    yieldedFlowerMassTenthGrams: nonNegativeBigIntInputSchema.optional(),
    yieldedNonFlowerMassTenthGrams: nonNegativeBigIntInputSchema.optional(),
    yieldedDiscreteUnits: z.number().int().min(0).optional(),
    yieldedTotalThcMg: nonNegativeBigIntInputSchema.nullable().optional(),
  })
  .strict();

export type UpsertRunOutputCommand = z.infer<typeof UpsertRunOutputCommandSchema>;

export const RemoveRunOutputCommandSchema = z
  .object({
    action: z.literal('remove-output').optional(),
    idempotencyKey: z.string().uuid(),
    productionRunId: z.string().uuid(),
    outputLotId: z.string().uuid(),
  })
  .strict();

export type RemoveRunOutputCommand = z.infer<typeof RemoveRunOutputCommandSchema>;

export const VoidProductionRunCommandSchema = z
  .object({
    action: z.literal('void-run').optional(),
    idempotencyKey: z.string().uuid(),
    productionRunId: z.string().uuid(),
    voidReason: z.string().trim().max(500),
  })
  .strict();

export type VoidProductionRunCommand = z.infer<
  typeof VoidProductionRunCommandSchema
>;

export const FinalizeProductionRunCommandSchema = z
  .object({
    action: z.literal('finalize-run').optional(),
    idempotencyKey: z.string().uuid(),
    productionRunId: z.string().uuid(),
    processLossMassTenthGrams: nonNegativeBigIntInputSchema,
    destroyedByproductMassTenthGrams: nonNegativeBigIntInputSchema,
    unaccountedVarianceTenthGrams: exactBigIntSchema,
    declaredTotalInputMassTenthGrams: positiveBigIntInputSchema.optional(),
    declaredTotalOutputMassTenthGrams: nonNegativeBigIntInputSchema.optional(),
    declaredRequiresQapVarianceReview: z.boolean().optional(),
    placeOutputsOnComplianceHold: z.boolean().optional(),
    qapVarianceReasonNote: z.string().trim().max(1000).optional(),
    verifiedByQapUserId: z.string().uuid().optional(),
    outputCtlsCategories: z
      .record(z.string().uuid(), z.enum(CTLS_REPORTING_CLASSES))
      .optional(),
  })
  .strict();

export type FinalizeProductionRunCommand = z.infer<
  typeof FinalizeProductionRunCommandSchema
>;

export const CanonicalEventReversalCommandSchema = z
  .object({
    action: z.literal('record-compensating-correction').optional(),
    idempotencyKey: z.string().uuid(),
    mode: z.literal('CANONICAL_EVENT_REVERSAL'),
    reversesCanonicalEventId: z.string().uuid(),
    reasonNote: z.string().trim().max(1000),
    overrideNetMassTenthGrams: exactBigIntSchema.optional(),
    overrideFlowerMassTenthGrams: exactBigIntSchema.optional(),
    overrideNonFlowerMassTenthGrams: exactBigIntSchema.optional(),
    overrideDiscreteUnits: z.number().int().optional(),
    overrideTotalThcMg: exactBigIntSchema.nullable().optional(),
  })
  .strict();

export const ReversalProductionRunCommandSchema = z
  .object({
    action: z.literal('record-compensating-correction').optional(),
    idempotencyKey: z.string().uuid(),
    mode: z.literal('REVERSAL_PRODUCTION_RUN'),
    reversesProductionRunId: z.string().uuid(),
    runNumber: z.string().trim().min(3).max(64).optional(),
    runType: z.enum(CANNABIS_RUN_TYPES).optional(),
    startedAt: z.string().nullable().optional(),
    reasonNote: z.string().trim().max(1000),
  })
  .strict();

export const RecordCompensatingCorrectionCommandSchema = z.discriminatedUnion(
  'mode',
  [CanonicalEventReversalCommandSchema, ReversalProductionRunCommandSchema],
);

export type RecordCompensatingCorrectionCommand = z.infer<
  typeof RecordCompensatingCorrectionCommandSchema
>;

export const RecordDestructionCommandSchema = z
  .object({
    action: z.literal('record-destruction').optional(),
    idempotencyKey: z.string().uuid(),
    lotId: z.string().uuid().optional(),
    lotBarcode: z.string().trim().min(1).max(64).optional(),
    destructionStream: z.enum(CANNABIS_DESTRUCTION_STREAMS),
    destroyedNetMassTenthGrams: nonNegativeBigIntInputSchema
      .nullable()
      .optional(),
    destroyedFlowerMassTenthGrams: nonNegativeBigIntInputSchema
      .nullable()
      .optional(),
    destroyedNonFlowerMassTenthGrams: nonNegativeBigIntInputSchema
      .nullable()
      .optional(),
    destroyedTotalThcMg: nonNegativeBigIntInputSchema.nullable().optional(),
    destroyedPlantCount: z.number().int().min(0).nullable().optional(),
    destroyedDiscreteUnits: z.number().int().min(0).nullable().optional(),
    destructionReason: z.string().trim().max(500),
    destructionMethod: z.string().trim().max(500),
    attestationStatement: z
      .string()
      .trim()
      .max(MAX_DESTRUCTION_ATTESTATION_LENGTH)
      .nullable()
      .optional(),
    evidencePhotoStorageKey: z.string().trim().max(512).nullable().optional(),
    witnessUserId: z.string().uuid().nullable().optional(),
    secondWitnessUserId: z.string().uuid().nullable().optional(),
    isExciseStamped: z.boolean().optional(),
  })
  .strict();

export type RecordDestructionCommand = z.infer<
  typeof RecordDestructionCommandSchema
>;

// ============================================================================
// Provenance & DTO Summaries (all BigInt fields serialized as decimal strings)
// ============================================================================

export type TimestampProvenanceSource =
  | 'EXPLICIT_CHOP_TIMESTAMP'
  | 'SERVER_CLOCK_FALLBACK';

export type RoomCodeProvenanceSource =
  | 'EXPLICIT_REQUESTED'
  | 'INHERITED_FROM_SOURCE_LOT'
  | 'LOCATION_CONTAINER_FALLBACK'
  | 'UNASSIGNED_MULTI_ROOM';

export interface ProductionLotSummary {
  readonly id: string;
  readonly organizationId: string;
  readonly lotBarcode: string;
  readonly strainId: string;
  readonly strainName: string;
  readonly parentMotherLotId: string | null;
  readonly lotStage: CannabisLotStage;
  readonly trackingUnit: CannabisTrackingUnit;
  readonly discreteUnits: number;
  readonly netMassTenthGrams: string;
  readonly netMassKg: string;
  readonly flowerMassTenthGrams: string;
  readonly nonFlowerMassTenthGrams: string;
  readonly totalThcMg: string | null;
  readonly isGrownOnSite: boolean;
  readonly roomCode: string | null;
  readonly storageLocationId: string | null;
  readonly locationBarcode: string | null;
  readonly complianceHold: boolean;
  readonly nncpNoticeId: string | null;
  readonly ctlsReportingCategory: CtlsReportingClass | null;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ProductionRunInputSummary {
  readonly id: string;
  readonly productionRunId: string;
  readonly sourceLotId: string;
  readonly sourceLotBarcode: string;
  readonly sourceLotStage: CannabisLotStage;
  readonly strainName: string;
  readonly sourceRoomCode: string | null;
  readonly sourceIsGrownOnSite: boolean;
  readonly sourceCtlsReportingCategory: CtlsReportingClass | null;
  readonly consumedMassTenthGrams: string;
  readonly consumedMassKg: string;
  readonly consumedFlowerMassTenthGrams: string;
  readonly consumedNonFlowerMassTenthGrams: string;
  readonly consumedDiscreteUnits: number;
  readonly consumedTotalThcMg: string | null;
}

export interface ProductionRunOutputSummary {
  readonly id: string;
  readonly productionRunId: string;
  readonly outputLotId: string;
  readonly outputLotBarcode: string;
  readonly outputLotStage: CannabisLotStage;
  readonly strainName: string;
  readonly outputRoomCode: string | null;
  readonly outputIsGrownOnSite: boolean;
  readonly outputComplianceHold: boolean;
  readonly outputCtlsReportingCategory: CtlsReportingClass | null;
  readonly yieldedMassTenthGrams: string;
  readonly yieldedMassKg: string;
  readonly yieldedFlowerMassTenthGrams: string;
  readonly yieldedNonFlowerMassTenthGrams: string;
  readonly yieldedDiscreteUnits: number;
  readonly yieldedTotalThcMg: string | null;
}

export interface CanonicalInventoryEventSummary {
  readonly id: string;
  readonly organizationId: string;
  readonly cannabisLotId: string;
  readonly lotBarcode: string;
  readonly productionRunId: string | null;
  readonly destructionLogId: string | null;
  readonly eventType: CanonicalCannabisEventType;
  readonly ctlsReportingCategory: CtlsReportingClass;
  readonly netMassTenthGrams: string;
  readonly flowerMassTenthGrams: string;
  readonly nonFlowerMassTenthGrams: string;
  readonly discreteUnits: number;
  readonly totalThcMg: string | null;
  readonly reversesCanonicalEventId: string | null;
  readonly reasonNote: string | null;
  readonly recordedByUserId: string;
  readonly occurredAt: string;
}

export interface ProductionRunSummary {
  readonly id: string;
  readonly organizationId: string;
  readonly runNumber: string;
  readonly runType: CannabisRunType;
  readonly status: CannabisProductionRunStatus;
  readonly totalInputMassTenthGrams: string;
  readonly totalInputMassKg: string;
  readonly totalOutputMassTenthGrams: string;
  readonly totalOutputMassKg: string;
  readonly processLossMassTenthGrams: string;
  readonly destroyedByproductMassTenthGrams: string;
  readonly unaccountedVarianceTenthGrams: string;
  readonly variancePercentage: string;
  readonly requiresQapVarianceReview: boolean;
  readonly qapVarianceReasonNote: string | null;
  readonly executedByUserId: string;
  readonly verifiedByQapUserId: string | null;
  readonly voidReason: string | null;
  readonly voidedAt: string | null;
  readonly reversesProductionRunId: string | null;
  readonly reversalReasonNote: string | null;
  readonly derivedOriginRoomCode: string | null;
  readonly startedAt: string;
  readonly completedAt: string | null;
  readonly inputs: readonly ProductionRunInputSummary[];
  readonly outputs: readonly ProductionRunOutputSummary[];
  readonly canonicalEvents: readonly CanonicalInventoryEventSummary[];
}

export interface MicroProcessingCapMeterSummary {
  readonly organizationId: string;
  readonly calendarYear: number;
  readonly timestampBasis: 'UTC_COMPLETED_AT';
  readonly annualCapTenthGrams: string;
  readonly annualCapKg: string;
  readonly onSiteGrownTenthGrams: string;
  readonly externalSourcedTenthGrams: string;
  readonly totalDriedEquivTenthGrams: string;
  readonly totalDriedEquivKg: string;
  readonly remainingCapTenthGrams: string | null;
  readonly remainingCapKg: string | null;
  readonly externalEntryCount: number;
  readonly s21_3ExemptionApplies: boolean;
  readonly exceedsCap: boolean;
}

export interface ProductionStrainSummary {
  readonly id: string;
  readonly name: string;
  readonly lineage: string | null;
}

export interface ProductionLocationSummary {
  readonly id: string;
  readonly organizationId: string;
  readonly fullQrBarcode: string;
  readonly siteCode: string;
  readonly zoneCode: string;
  readonly containerCode: string;
  readonly allowedOrgType: OrganizationType;
  readonly locationOperationalStatus: LocationOperationalStatus;
}

export interface ProductionOverviewResult {
  readonly organizationId: string;
  readonly organizationName: string;
  readonly calendarYear: number;
  readonly qapVarianceThresholdBps: number;
  readonly curingMoistureLossMinBps: number;
  readonly curingMoistureLossMaxBps: number;
  readonly runs: readonly ProductionRunSummary[];
  readonly lots: readonly ProductionLotSummary[];
  readonly strains: readonly ProductionStrainSummary[];
  readonly locations: readonly ProductionLocationSummary[];
  readonly microProcessingCapStatus: MicroProcessingCapMeterSummary;
}

export interface RecordHarvestIntakeResult {
  readonly replayed: boolean;
  readonly lot: ProductionLotSummary;
  readonly canonicalInventoryEventId: string;
  readonly custodyEventId: string;
  readonly ctlsReportingCategory: CtlsReportingClass;
  readonly harvestedAtSource: TimestampProvenanceSource;
  readonly roomCodeSource: RoomCodeProvenanceSource;
  readonly warnings: readonly string[];
}

export interface CreateProductionRunResult {
  readonly replayed: boolean;
  readonly run: ProductionRunSummary;
  readonly startedAtSource: TimestampProvenanceSource;
}

export interface MutateProductionRunResult {
  readonly replayed: boolean;
  readonly run: ProductionRunSummary;
}

export interface FinalizeProductionRunResult {
  readonly replayed: boolean;
  readonly run: ProductionRunSummary;
  readonly canonicalEventIds: readonly string[];
  readonly microProcessingCapStatus: MicroProcessingCapMeterSummary;
  readonly requiresQapVarianceReview: boolean;
  readonly allOutputsOnComplianceHold: boolean;
  readonly boundaryKind: 'INTERNAL_QAP_POLICY';
  readonly isStatutoryAllowance: false;
  readonly warnings: readonly string[];
}

export interface CompensatingCorrectionResult {
  readonly replayed: boolean;
  readonly mode: 'CANONICAL_EVENT_REVERSAL' | 'REVERSAL_PRODUCTION_RUN';
  readonly canonicalEvent?: CanonicalInventoryEventSummary;
  readonly updatedLot?: ProductionLotSummary;
  readonly reversalRun?: ProductionRunSummary;
}

export interface DestructionWitnessCandidate {
  readonly userId: string;
  readonly fullName: string;
  readonly role: UserRole;
}

export interface CannabisDestructionLogSummary {
  readonly id: string;
  readonly organizationId: string;
  readonly lotId: string;
  readonly lotBarcode: string;
  readonly lotStage: CannabisLotStage;
  readonly strainName: string;
  readonly destructionStream: CannabisDestructionStream;
  readonly destroyedNetMassTenthGrams: string | null;
  readonly destroyedNetMassKg: string | null;
  readonly destroyedPlantCount: number | null;
  readonly destructionReason: string;
  readonly destructionMethod: string;
  readonly attestationStatement: string | null;
  readonly evidencePhotoStorageKey: string | null;
  readonly primaryUserId: string;
  readonly witnessUserId: string | null;
  readonly secondWitnessUserId: string | null;
  readonly destroyedAt: string;
  readonly canonicalEventId: string | null;
  readonly ctlsReportingCategory: CtlsReportingClass | null;
}

export interface DestructionOverviewResult {
  readonly organizationId: string;
  readonly organizationName: string;
  readonly requireSecondWitnessForExciseStampedDestruction: boolean;
  readonly logs: readonly CannabisDestructionLogSummary[];
  readonly lots: readonly ProductionLotSummary[];
  readonly witnessCandidates: readonly DestructionWitnessCandidate[];
}

export interface UploadDestructionEvidenceResult {
  readonly storageKey: string;
  readonly sha256Hash: string;
}

export interface RecordDestructionResult {
  readonly replayed: boolean;
  readonly log: CannabisDestructionLogSummary;
  readonly updatedLot: ProductionLotSummary;
  readonly canonicalInventoryEventId: string | null;
  readonly requiredWitnessCount: 0 | 1 | 2;
  readonly requiresSection229Record: boolean;
  readonly requiresCtlsDestructionReporting: boolean;
  readonly boundaryKind: 'STATUTORY_HEALTH_CANADA_SOR_2025_45';
}

// ============================================================================
// Pure Domain & Contract Helpers (CTLS Continuity, 5-Field B300, Room & Cap)
// ============================================================================

export function parseIsoTimestampOrThrow(
  raw: string,
  fieldName: string,
): Date {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new DomainRuleError(
      'INVALID_TIMESTAMP',
      `${fieldName} cannot be empty when provided.`,
      { fieldName },
    );
  }
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    throw new DomainRuleError(
      'INVALID_TIMESTAMP',
      `${fieldName} must be a valid ISO-8601 timestamp.`,
      { fieldName, raw },
    );
  }
  return parsed;
}

export function buildCanonicalLotBarcode(year: number, lotId: string): string {
  const hexSuffix = lotId.replace(/-/g, '').slice(0, 8).toUpperCase();
  return `LOT-${year}-${hexSuffix}`;
}

export function buildCanonicalRunNumber(year: number, runId: string): string {
  const hexSuffix = runId.replace(/-/g, '').slice(0, 8).toUpperCase();
  return `RUN-BROCK-${year}-${hexSuffix}`;
}

/**
 * Deterministic mapping from `CannabisLotStage` + exclusive B300 duty basis
 * to one of the 14 Health Canada CTLS reporting classes.
 */
export function mapCannabisLotStageToCtlsCategory(params: {
  readonly lotStage: CannabisLotStage;
  readonly flowerMassTenthGrams: bigint;
  readonly nonFlowerMassTenthGrams: bigint;
  readonly totalThcMg: bigint | null;
  readonly requestedCategory?: CtlsReportingClass | null;
}): CtlsReportingClass {
  const {
    lotStage,
    flowerMassTenthGrams,
    nonFlowerMassTenthGrams,
    totalThcMg,
    requestedCategory,
  } = params;

  const hasThc = totalThcMg !== null && totalThcMg > 0n;
  const hasAnatomical = flowerMassTenthGrams > 0n || nonFlowerMassTenthGrams > 0n;
  if (hasThc && hasAnatomical) {
    throw new DomainRuleError(
      'B300_AMBIGUOUS_DUTY_BASIS',
      `Lot stage "${lotStage}" mixes extract totalThcMg with anatomical flower/non-flower mass.`,
      { lotStage },
    );
  }

  let allowed: readonly CtlsReportingClass[];
  let fallback: CtlsReportingClass;

  switch (lotStage) {
    case 'MOTHER_PLANT':
    case 'CLONE_TRAY':
    case 'VEGETATIVE_BATCH':
      allowed = ['VEGETATIVE_PLANTS', 'WHOLE_CANNABIS_PLANTS'];
      fallback = 'VEGETATIVE_PLANTS';
      break;
    case 'FRESH_HARVEST':
      allowed = ['FRESH_CANNABIS'];
      fallback = 'FRESH_CANNABIS';
      break;
    case 'DRIED_FLOWER':
    case 'TRIM_BIOMASS':
      allowed = ['DRIED_CANNABIS'];
      fallback = 'DRIED_CANNABIS';
      break;
    case 'BUBBLE_HASH_INTERMEDIATE':
    case 'CRUDE_EXTRACT':
    case 'DISTILLATE_OR_ISOLATE':
      allowed = [
        'PURE_INTERMEDIATES',
        'EXTRACTS_INHALED',
        'EXTRACTS_INGESTED',
        'EXTRACTS_OTHER',
      ];
      fallback = 'PURE_INTERMEDIATES';
      break;
    case 'LIVE_ROSIN_EXTRACT':
      allowed = [
        'EXTRACTS_INHALED',
        'EXTRACTS_INGESTED',
        'EXTRACTS_OTHER',
        'EDIBLES_SOLIDS',
        'EDIBLES_NON_SOLIDS',
        'TOPICALS',
        'PURE_INTERMEDIATES',
      ];
      fallback = 'EXTRACTS_INHALED';
      break;
    case 'PACKAGED_RETAIL_UNIT': {
      const derived: CtlsReportingClass = hasThc
        ? 'PACKAGED_EXTRACTS_AND_OTHER'
        : 'PACKAGED_DRIED_AND_FRESH';
      allowed = [derived];
      fallback = derived;
      break;
    }
  }

  if (requestedCategory !== undefined && requestedCategory !== null) {
    if (!allowed.includes(requestedCategory)) {
      throw new DomainRuleError(
        'INVALID_CTLS_CLASS',
        `CTLS category "${requestedCategory}" is incompatible with lotStage "${lotStage}". Allowed: ${allowed.join(', ')}.`,
        { lotStage, requestedCategory, allowed },
      );
    }
    return requestedCategory;
  }

  return fallback;
}

/**
 * Resolves and enforces per-lot `ctlsReportingCategory` continuity across
 * the append-only `CanonicalInventoryEvent` ledger.
 */
export function resolveImmutableLotCtlsCategory(params: {
  readonly lotId: string;
  readonly lotStage: CannabisLotStage;
  readonly priorCtlsCategory: CtlsReportingClass | null;
  readonly flowerMassTenthGrams: bigint;
  readonly nonFlowerMassTenthGrams: bigint;
  readonly totalThcMg: bigint | null;
  readonly requestedCategory?: CtlsReportingClass | null;
  readonly isCreditAddition?: boolean;
}): CtlsReportingClass {
  const hasThc = params.totalThcMg !== null && params.totalThcMg > 0n;
  const hasAnatomical =
    params.flowerMassTenthGrams > 0n || params.nonFlowerMassTenthGrams > 0n;

  if (hasThc && hasAnatomical) {
    throw new DomainRuleError(
      'B300_AMBIGUOUS_DUTY_BASIS',
      `Lot "${params.lotId}" mixes extract totalThcMg with anatomical flower/non-flower mass.`,
      { lotId: params.lotId, lotStage: params.lotStage },
    );
  }

  if (params.priorCtlsCategory !== null) {
    if (
      params.requestedCategory !== undefined &&
      params.requestedCategory !== null &&
      params.requestedCategory !== params.priorCtlsCategory
    ) {
      throw new ProductionAndDestructionError(
        'CTLS_CATEGORY_MISMATCH',
        `Lot "${params.lotId}" is already established under CTLS category "${params.priorCtlsCategory}" and cannot switch to "${params.requestedCategory}".`,
        {
          lotId: params.lotId,
          establishedCategory: params.priorCtlsCategory,
          requestedCategory: params.requestedCategory,
        },
      );
    }

    if (params.lotStage === 'PACKAGED_RETAIL_UNIT') {
      if (params.priorCtlsCategory === 'PACKAGED_DRIED_AND_FRESH' && hasThc) {
        throw new ProductionAndDestructionError(
          'CTLS_CATEGORY_MISMATCH',
          `Lot "${params.lotId}" is established as PACKAGED_DRIED_AND_FRESH and cannot accept extract totalThcMg.`,
          {
            lotId: params.lotId,
            establishedCategory: params.priorCtlsCategory,
          },
        );
      }
      if (
        params.priorCtlsCategory === 'PACKAGED_EXTRACTS_AND_OTHER' &&
        hasAnatomical
      ) {
        throw new ProductionAndDestructionError(
          'CTLS_CATEGORY_MISMATCH',
          `Lot "${params.lotId}" is established as PACKAGED_EXTRACTS_AND_OTHER and cannot accept anatomical flower/non-flower mass.`,
          {
            lotId: params.lotId,
            establishedCategory: params.priorCtlsCategory,
          },
        );
      }
      if (params.isCreditAddition) {
        if (
          params.priorCtlsCategory === 'PACKAGED_EXTRACTS_AND_OTHER' &&
          !hasThc
        ) {
          throw new ProductionAndDestructionError(
            'CTLS_CATEGORY_MISMATCH',
            `Lot "${params.lotId}" is established as PACKAGED_EXTRACTS_AND_OTHER and requires positive totalThcMg on additions.`,
            {
              lotId: params.lotId,
              establishedCategory: params.priorCtlsCategory,
            },
          );
        }
        if (
          params.priorCtlsCategory === 'PACKAGED_DRIED_AND_FRESH' &&
          !hasAnatomical
        ) {
          throw new ProductionAndDestructionError(
            'CTLS_CATEGORY_MISMATCH',
            `Lot "${params.lotId}" is established as PACKAGED_DRIED_AND_FRESH and requires anatomical flower/non-flower mass on additions.`,
            {
              lotId: params.lotId,
              establishedCategory: params.priorCtlsCategory,
            },
          );
        }
      }
    } else if (EXTRACT_LOT_STAGES.has(params.lotStage) && hasAnatomical) {
      throw new DomainRuleError(
        'B300_AMBIGUOUS_DUTY_BASIS',
        `Extract lot "${params.lotId}" (${params.lotStage}) cannot carry anatomical flower/non-flower mass.`,
        { lotId: params.lotId, lotStage: params.lotStage },
      );
    } else if (
      (params.lotStage === 'FRESH_HARVEST' ||
        params.lotStage === 'DRIED_FLOWER' ||
        params.lotStage === 'TRIM_BIOMASS') &&
      hasThc
    ) {
      throw new DomainRuleError(
        'B300_AMBIGUOUS_DUTY_BASIS',
        `Anatomical lot "${params.lotId}" (${params.lotStage}) cannot carry extract totalThcMg.`,
        { lotId: params.lotId, lotStage: params.lotStage },
      );
    }

    return params.priorCtlsCategory;
  }

  return mapCannabisLotStageToCtlsCategory({
    lotStage: params.lotStage,
    flowerMassTenthGrams: params.flowerMassTenthGrams,
    nonFlowerMassTenthGrams: params.nonFlowerMassTenthGrams,
    totalThcMg: params.totalThcMg,
    requestedCategory: params.requestedCategory,
  });
}

export interface StageFiveFieldBalances {
  readonly netMassTenthGrams: bigint;
  readonly flowerMassTenthGrams: bigint;
  readonly nonFlowerMassTenthGrams: bigint;
  readonly totalThcMg: bigint | null;
  readonly discreteUnits: number;
}

/**
 * Enforces exact stage-driven 5-field CRA Form B300 sub-balance conservation
 * for positive intakes/yields (`ADDITION`) and exact integer deductions
 * (`DEDUCTION`) with zero proportional rounding and zero ambiguous duty bases.
 */
export function resolveStageSubBalances(
  params:
    | {
        readonly mode: 'ADDITION';
        readonly lotStage: CannabisLotStage;
        readonly netMassTenthGrams: bigint;
        readonly flowerMassTenthGrams?: bigint;
        readonly nonFlowerMassTenthGrams?: bigint;
        readonly totalThcMg?: bigint | null;
        readonly discreteUnits?: number;
        readonly requirePositiveYield?: boolean;
      }
    | {
        readonly mode: 'DEDUCTION';
        readonly lot: {
          readonly id: string;
          readonly lotStage: CannabisLotStage;
          readonly trackingUnit: CannabisTrackingUnit;
          readonly netMassTenthGrams: bigint;
          readonly flowerMassTenthGrams: bigint;
          readonly nonFlowerMassTenthGrams: bigint;
          readonly totalThcMg: bigint | null;
          readonly discreteUnits: number;
        };
        readonly deltaMassTenthGrams: bigint;
        readonly deltaFlowerMassTenthGrams?: bigint | null;
        readonly deltaNonFlowerMassTenthGrams?: bigint | null;
        readonly deltaTotalThcMg?: bigint | null;
        readonly deltaDiscreteUnits?: number | null;
        readonly requireDiscreteUnitsOnPackaged?: boolean;
        readonly discreteUnitsErrorCode?:
          | 'DESTRUCTION_DISCRETE_UNITS_REQUIRED'
          | 'B300_SUBBALANCE_REQUIRED';
      },
): StageFiveFieldBalances {
  if (params.mode === 'ADDITION') {
    const netMass = params.netMassTenthGrams;
    const units = params.discreteUnits ?? 0;
    const reqThc = params.totalThcMg ?? null;

    if (netMass < 0n || units < 0 || !Number.isSafeInteger(units)) {
      throw new ProductionAndDestructionError(
        'INVALID_PRODUCTION_INPUT',
        'Mass and discreteUnits must be non-negative.',
      );
    }
    if (reqThc !== null && reqThc < 0n) {
      throw new ProductionAndDestructionError(
        'INVALID_PRODUCTION_INPUT',
        'totalThcMg must be non-negative when provided.',
      );
    }

    if (PLANT_TRACKED_LOT_STAGES.includes(params.lotStage)) {
      if (
        netMass !== 0n ||
        (params.flowerMassTenthGrams ?? 0n) !== 0n ||
        (params.nonFlowerMassTenthGrams ?? 0n) !== 0n ||
        (reqThc !== null && reqThc !== 0n)
      ) {
        throw new ProductionAndDestructionError(
          'INVALID_PRODUCTION_INPUT',
          `Plant-tracked stage "${params.lotStage}" cannot carry gram mass or THC mg balances.`,
        );
      }
      if (params.requirePositiveYield && units <= 0) {
        throw new ProductionAndDestructionError(
          'INVALID_PRODUCTION_INPUT',
          `Plant-tracked stage "${params.lotStage}" requires positive discreteUnits.`,
        );
      }
      return {
        netMassTenthGrams: 0n,
        flowerMassTenthGrams: 0n,
        nonFlowerMassTenthGrams: 0n,
        totalThcMg: null,
        discreteUnits: units,
      };
    }

    if (EXTRACT_LOT_STAGES.has(params.lotStage)) {
      if (units > 0) {
        throw new ProductionAndDestructionError(
          'INVALID_PRODUCTION_INPUT',
          `Mass-tracked stage "${params.lotStage}" cannot carry discreteUnits > 0.`,
        );
      }
      const f = params.flowerMassTenthGrams ?? 0n;
      const nf = params.nonFlowerMassTenthGrams ?? 0n;
      if (f !== 0n || nf !== 0n) {
        throw new DomainRuleError(
          'B300_AMBIGUOUS_DUTY_BASIS',
          `Extract stage "${params.lotStage}" cannot carry anatomical flower or non-flower mass.`,
          { lotStage: params.lotStage },
        );
      }
      if (params.requirePositiveYield && netMass <= 0n) {
        throw new DomainRuleError(
          'PRODUCTION_RUN_OUTPUTS_REQUIRED',
          `Extract stage "${params.lotStage}" requires positive yieldedMassTenthGrams.`,
        );
      }
      return {
        netMassTenthGrams: netMass,
        flowerMassTenthGrams: 0n,
        nonFlowerMassTenthGrams: 0n,
        totalThcMg: reqThc,
        discreteUnits: 0,
      };
    }

    if (params.lotStage === 'DRIED_FLOWER') {
      if (units > 0) {
        throw new ProductionAndDestructionError(
          'INVALID_PRODUCTION_INPUT',
          'Mass-tracked stage "DRIED_FLOWER" cannot carry discreteUnits > 0.',
        );
      }
      if (params.requirePositiveYield && netMass <= 0n) {
        throw new DomainRuleError(
          'PRODUCTION_RUN_OUTPUTS_REQUIRED',
          'Mass-tracked stage "DRIED_FLOWER" requires positive yieldedMassTenthGrams.',
        );
      }
      if (reqThc !== null && reqThc !== 0n) {
        throw new DomainRuleError(
          'B300_AMBIGUOUS_DUTY_BASIS',
          'DRIED_FLOWER cannot carry extract totalThcMg.',
        );
      }
      const flower = params.flowerMassTenthGrams ?? netMass;
      const nonFlower = params.nonFlowerMassTenthGrams ?? 0n;
      if (nonFlower !== 0n || flower !== netMass) {
        throw new ProductionAndDestructionError(
          'B300_SUBBALANCE_REQUIRED',
          `DRIED_FLOWER requires flowerMassTenthGrams (${flower.toString()}) === netMassTenthGrams (${netMass.toString()}) and nonFlowerMassTenthGrams === 0.`,
        );
      }
      return {
        netMassTenthGrams: netMass,
        flowerMassTenthGrams: flower,
        nonFlowerMassTenthGrams: 0n,
        totalThcMg: null,
        discreteUnits: 0,
      };
    }

    if (params.lotStage === 'TRIM_BIOMASS') {
      if (units > 0) {
        throw new ProductionAndDestructionError(
          'INVALID_PRODUCTION_INPUT',
          'Mass-tracked stage "TRIM_BIOMASS" cannot carry discreteUnits > 0.',
        );
      }
      if (params.requirePositiveYield && netMass <= 0n) {
        throw new DomainRuleError(
          'PRODUCTION_RUN_OUTPUTS_REQUIRED',
          'Mass-tracked stage "TRIM_BIOMASS" requires positive yieldedMassTenthGrams.',
        );
      }
      if (reqThc !== null && reqThc !== 0n) {
        throw new DomainRuleError(
          'B300_AMBIGUOUS_DUTY_BASIS',
          'TRIM_BIOMASS cannot carry extract totalThcMg.',
        );
      }
      const flower = params.flowerMassTenthGrams ?? 0n;
      const nonFlower = params.nonFlowerMassTenthGrams ?? netMass;
      if (flower !== 0n || nonFlower !== netMass) {
        throw new ProductionAndDestructionError(
          'B300_SUBBALANCE_REQUIRED',
          `TRIM_BIOMASS requires nonFlowerMassTenthGrams (${nonFlower.toString()}) === netMassTenthGrams (${netMass.toString()}) and flowerMassTenthGrams === 0.`,
        );
      }
      return {
        netMassTenthGrams: netMass,
        flowerMassTenthGrams: 0n,
        nonFlowerMassTenthGrams: nonFlower,
        totalThcMg: null,
        discreteUnits: 0,
      };
    }

    if (params.lotStage === 'FRESH_HARVEST') {
      if (units > 0) {
        throw new ProductionAndDestructionError(
          'INVALID_PRODUCTION_INPUT',
          'Mass-tracked stage "FRESH_HARVEST" cannot carry discreteUnits > 0.',
        );
      }
      if (params.requirePositiveYield && netMass <= 0n) {
        throw new DomainRuleError(
          'PRODUCTION_RUN_OUTPUTS_REQUIRED',
          'Mass-tracked stage "FRESH_HARVEST" requires positive yieldedMassTenthGrams.',
        );
      }
      if (reqThc !== null && reqThc !== 0n) {
        throw new DomainRuleError(
          'B300_AMBIGUOUS_DUTY_BASIS',
          'FRESH_HARVEST cannot carry extract totalThcMg.',
        );
      }
      const { flower, nonFlower } = resolveAnatomicalSplit(
        netMass,
        params.flowerMassTenthGrams,
        params.nonFlowerMassTenthGrams,
        'FRESH_HARVEST',
      );
      return {
        netMassTenthGrams: netMass,
        flowerMassTenthGrams: flower,
        nonFlowerMassTenthGrams: nonFlower,
        totalThcMg: null,
        discreteUnits: 0,
      };
    }

    // PACKAGED_RETAIL_UNIT
    if (params.requirePositiveYield !== false && (units <= 0 || netMass <= 0n)) {
      throw new ProductionAndDestructionError(
        'B300_SUBBALANCE_REQUIRED',
        'PACKAGED_RETAIL_UNIT requires both positive discreteUnits and positive netMassTenthGrams.',
      );
    }

    const explicitFlower = params.flowerMassTenthGrams;
    const explicitNonFlower = params.nonFlowerMassTenthGrams;
    const hasExplicitAnatomical =
      (explicitFlower !== undefined && explicitFlower > 0n) ||
      (explicitNonFlower !== undefined && explicitNonFlower > 0n);

    if (reqThc !== null && reqThc > 0n) {
      if (hasExplicitAnatomical) {
        throw new DomainRuleError(
          'B300_AMBIGUOUS_DUTY_BASIS',
          'PACKAGED_RETAIL_UNIT cannot mix positive totalThcMg with anatomical flower/non-flower mass.',
        );
      }
      return {
        netMassTenthGrams: netMass,
        flowerMassTenthGrams: 0n,
        nonFlowerMassTenthGrams: 0n,
        totalThcMg: reqThc,
        discreteUnits: units,
      };
    }

    if (reqThc !== null && reqThc === 0n && !hasExplicitAnatomical) {
      throw new DomainRuleError(
        'B300_AMBIGUOUS_DUTY_BASIS',
        'PACKAGED_RETAIL_UNIT with extract totalThcMg=0 requires positive totalThcMg or anatomical flower/non-flower mass.',
      );
    }

    const { flower, nonFlower } = resolveAnatomicalSplit(
      netMass,
      explicitFlower,
      explicitNonFlower,
      'PACKAGED_RETAIL_UNIT',
    );
    return {
      netMassTenthGrams: netMass,
      flowerMassTenthGrams: flower,
      nonFlowerMassTenthGrams: nonFlower,
      totalThcMg: null,
      discreteUnits: units,
    };
  }

  // DEDUCTION mode
  const { lot } = params;
  const deltaMass = params.deltaMassTenthGrams;

  if (lot.trackingUnit === 'PLANTS' || PLANT_TRACKED_LOT_STAGES.includes(lot.lotStage)) {
    const units = params.deltaDiscreteUnits ?? 0;
    if (deltaMass !== 0n) {
      throw new ProductionAndDestructionError(
        'INVALID_PRODUCTION_INPUT',
        `Plant-tracked lot "${lot.id}" cannot deduct gram mass.`,
      );
    }
    if (!Number.isSafeInteger(units) || units <= 0) {
      throw new DomainRuleError(
        'DESTRUCTION_PLANT_COUNT_REQUIRED',
        `Plant-tracked lot "${lot.id}" requires positive discreteUnits deduction.`,
      );
    }
    if (units > lot.discreteUnits) {
      throw new DomainRuleError(
        'INSUFFICIENT_LOT_MASS',
        `Lot "${lot.id}" has ${lot.discreteUnits} plant(s) available, cannot deduct ${units}.`,
        { lotId: lot.id, availableUnits: lot.discreteUnits, requestedUnits: units },
      );
    }
    return {
      netMassTenthGrams: 0n,
      flowerMassTenthGrams: 0n,
      nonFlowerMassTenthGrams: 0n,
      totalThcMg: null,
      discreteUnits: units,
    };
  }

  if (deltaMass <= 0n) {
    throw new DomainRuleError(
      'INVALID_BIGINT_MASS',
      `Lot "${lot.id}" deduction requires strictly positive netMassTenthGrams.`,
      { lotId: lot.id },
    );
  }

  if (deltaMass > lot.netMassTenthGrams) {
    throw new DomainRuleError(
      'INSUFFICIENT_LOT_MASS',
      `Lot "${lot.id}" has ${lot.netMassTenthGrams.toString()} tenth-grams available, cannot deduct ${deltaMass.toString()}.`,
      {
        lotId: lot.id,
        availableMassTenthGrams: lot.netMassTenthGrams.toString(),
        requestedMassTenthGrams: deltaMass.toString(),
      },
    );
  }

  let deltaUnits = params.deltaDiscreteUnits ?? 0;
  if (!Number.isSafeInteger(deltaUnits) || deltaUnits < 0) {
    throw new ProductionAndDestructionError(
      'INVALID_PRODUCTION_INPUT',
      'discreteUnits deduction must be a non-negative integer.',
    );
  }

  if (lot.lotStage === 'PACKAGED_RETAIL_UNIT') {
    if (params.requireDiscreteUnitsOnPackaged !== false && deltaUnits <= 0) {
      const code =
        params.discreteUnitsErrorCode ?? 'DESTRUCTION_DISCRETE_UNITS_REQUIRED';
      throw new ProductionAndDestructionError(
        code,
        `PACKAGED_RETAIL_UNIT lot "${lot.id}" requires positive integer discreteUnits alongside netMassTenthGrams.`,
        { lotId: lot.id },
      );
    }
    if (deltaUnits > lot.discreteUnits) {
      throw new ProductionAndDestructionError(
        'INSUFFICIENT_LOT_SUBBALANCE',
        `PACKAGED_RETAIL_UNIT lot "${lot.id}" has ${lot.discreteUnits} unit(s) available, cannot deduct ${deltaUnits}.`,
        { lotId: lot.id, availableUnits: lot.discreteUnits, requestedUnits: deltaUnits },
      );
    }
    const remMass = lot.netMassTenthGrams - deltaMass;
    const remUnits = lot.discreteUnits - deltaUnits;
    if ((remMass === 0n) !== (remUnits === 0)) {
      throw new ProductionAndDestructionError(
        'B300_ORPHAN_SUBBALANCE',
        `PACKAGED_RETAIL_UNIT lot "${lot.id}" must exhaust discreteUnits and netMassTenthGrams in lockstep (remaining mass=${remMass.toString()}, remaining units=${remUnits}).`,
        {
          lotId: lot.id,
          remainingMassTenthGrams: remMass.toString(),
          remainingDiscreteUnits: remUnits,
        },
      );
    }
  } else if (deltaUnits > lot.discreteUnits) {
    throw new ProductionAndDestructionError(
      'INSUFFICIENT_LOT_SUBBALANCE',
      `Lot "${lot.id}" has ${lot.discreteUnits} discreteUnits available, cannot deduct ${deltaUnits}.`,
    );
  }

  const reqFlower = params.deltaFlowerMassTenthGrams ?? undefined;
  const reqNonFlower = params.deltaNonFlowerMassTenthGrams ?? undefined;
  const reqThc = params.deltaTotalThcMg ?? undefined;

  if (
    reqThc !== undefined &&
    reqThc !== null &&
    reqThc > 0n &&
    ((reqFlower !== undefined && reqFlower !== null && reqFlower > 0n) ||
      (reqNonFlower !== undefined && reqNonFlower !== null && reqNonFlower > 0n))
  ) {
    throw new DomainRuleError(
      'B300_AMBIGUOUS_DUTY_BASIS',
      `Lot "${lot.id}" deduction mixes extract totalThcMg with anatomical flower/non-flower mass.`,
      { lotId: lot.id },
    );
  }

  let deltaFlower = 0n;
  let deltaNonFlower = 0n;
  let deltaThc: bigint | null = null;

  if (lot.totalThcMg !== null && lot.totalThcMg > 0n) {
    if (
      (reqFlower !== undefined && reqFlower !== null && reqFlower !== 0n) ||
      (reqNonFlower !== undefined && reqNonFlower !== null && reqNonFlower !== 0n)
    ) {
      throw new DomainRuleError(
        'B300_AMBIGUOUS_DUTY_BASIS',
        `Extract/THC lot "${lot.id}" cannot deduct anatomical flower or non-flower mass.`,
        { lotId: lot.id },
      );
    }

    if (reqThc === undefined || reqThc === null) {
      if (deltaMass === lot.netMassTenthGrams) {
        deltaThc = lot.totalThcMg;
      } else {
        throw new ProductionAndDestructionError(
          'B300_THC_DELTA_REQUIRED',
          `Partial deduction of THC-tracked lot "${lot.id}" requires explicit integer totalThcMg delta (proportional rounding is prohibited).`,
          {
            lotId: lot.id,
            availableTotalThcMg: lot.totalThcMg.toString(),
            deltaMassTenthGrams: deltaMass.toString(),
          },
        );
      }
    } else {
      if (reqThc <= 0n) {
        throw new ProductionAndDestructionError(
          'B300_THC_DELTA_REQUIRED',
          `THC delta on lot "${lot.id}" must be strictly positive.`,
          { lotId: lot.id },
        );
      }
      if (reqThc > lot.totalThcMg) {
        throw new ProductionAndDestructionError(
          'INSUFFICIENT_LOT_SUBBALANCE',
          `Lot "${lot.id}" has ${lot.totalThcMg.toString()} mg THC available, cannot deduct ${reqThc.toString()} mg.`,
          {
            lotId: lot.id,
            availableTotalThcMg: lot.totalThcMg.toString(),
            requestedTotalThcMg: reqThc.toString(),
          },
        );
      }
      deltaThc = reqThc;
    }
  } else if (EXTRACT_LOT_STAGES.has(lot.lotStage)) {
    if (
      (reqFlower !== undefined && reqFlower !== null && reqFlower !== 0n) ||
      (reqNonFlower !== undefined && reqNonFlower !== null && reqNonFlower !== 0n)
    ) {
      throw new DomainRuleError(
        'B300_AMBIGUOUS_DUTY_BASIS',
        `Extract lot "${lot.id}" cannot deduct anatomical flower/non-flower mass.`,
        { lotId: lot.id },
      );
    }
    if (reqThc !== undefined && reqThc !== null && reqThc > 0n) {
      throw new ProductionAndDestructionError(
        'INSUFFICIENT_LOT_SUBBALANCE',
        `Lot "${lot.id}" has 0 mg THC recorded, cannot deduct ${reqThc.toString()} mg.`,
      );
    }
    deltaThc = lot.totalThcMg !== null ? 0n : null;
  } else {
    if (reqThc !== undefined && reqThc !== null && reqThc > 0n) {
      throw new DomainRuleError(
        'B300_AMBIGUOUS_DUTY_BASIS',
        `Anatomical lot "${lot.id}" (${lot.lotStage}) cannot deduct extract totalThcMg.`,
        { lotId: lot.id, lotStage: lot.lotStage },
      );
    }

    if (reqFlower !== undefined && reqFlower !== null && reqNonFlower !== undefined && reqNonFlower !== null) {
      if (reqFlower < 0n || reqNonFlower < 0n || reqFlower + reqNonFlower !== deltaMass) {
        throw new ProductionAndDestructionError(
          'B300_SUBBALANCE_REQUIRED',
          `flowerMass + nonFlowerMass must equal deltaMass (${deltaMass.toString()}) on lot "${lot.id}".`,
        );
      }
      deltaFlower = reqFlower;
      deltaNonFlower = reqNonFlower;
    } else if (reqFlower !== undefined || reqNonFlower !== undefined) {
      if (lot.flowerMassTenthGrams > 0n && lot.nonFlowerMassTenthGrams > 0n) {
        throw new ProductionAndDestructionError(
          'B300_SUBBALANCE_REQUIRED',
          `Mixed anatomical lot "${lot.id}" requires both flowerMassTenthGrams and nonFlowerMassTenthGrams deltas.`,
          { lotId: lot.id },
        );
      }
      const f = reqFlower ?? deltaMass - (reqNonFlower ?? 0n);
      const nf = reqNonFlower ?? deltaMass - f;
      if (f < 0n || nf < 0n || f + nf !== deltaMass) {
        throw new ProductionAndDestructionError(
          'B300_SUBBALANCE_REQUIRED',
          `flowerMass + nonFlowerMass must equal deltaMass (${deltaMass.toString()}) on lot "${lot.id}".`,
        );
      }
      deltaFlower = f;
      deltaNonFlower = nf;
    } else if (deltaMass === lot.netMassTenthGrams) {
      deltaFlower = lot.flowerMassTenthGrams;
      deltaNonFlower = lot.nonFlowerMassTenthGrams;
    } else if (lot.flowerMassTenthGrams > 0n && lot.nonFlowerMassTenthGrams === 0n) {
      deltaFlower = deltaMass;
      deltaNonFlower = 0n;
    } else if (lot.nonFlowerMassTenthGrams > 0n && lot.flowerMassTenthGrams === 0n) {
      deltaFlower = 0n;
      deltaNonFlower = deltaMass;
    } else if (lot.flowerMassTenthGrams > 0n && lot.nonFlowerMassTenthGrams > 0n) {
      throw new ProductionAndDestructionError(
        'B300_SUBBALANCE_REQUIRED',
        `Partial deduction of mixed anatomical lot "${lot.id}" requires explicit flowerMassTenthGrams and nonFlowerMassTenthGrams deltas.`,
        { lotId: lot.id },
      );
    } else {
      throw new ProductionAndDestructionError(
        'B300_ORPHAN_SUBBALANCE',
        `Lot "${lot.id}" has zero flower and non-flower sub-balances against positive netMassTenthGrams.`,
        { lotId: lot.id },
      );
    }

    if (deltaFlower > lot.flowerMassTenthGrams || deltaNonFlower > lot.nonFlowerMassTenthGrams) {
      throw new ProductionAndDestructionError(
        'INSUFFICIENT_LOT_SUBBALANCE',
        `Lot "${lot.id}" has insufficient flower/non-flower sub-balance for requested deduction.`,
        {
          lotId: lot.id,
          availableFlowerMassTenthGrams: lot.flowerMassTenthGrams.toString(),
          availableNonFlowerMassTenthGrams: lot.nonFlowerMassTenthGrams.toString(),
          requestedFlowerMassTenthGrams: deltaFlower.toString(),
          requestedNonFlowerMassTenthGrams: deltaNonFlower.toString(),
        },
      );
    }
  }

  const remMass = lot.netMassTenthGrams - deltaMass;
  const remFlower = lot.flowerMassTenthGrams - deltaFlower;
  const remNonFlower = lot.nonFlowerMassTenthGrams - deltaNonFlower;
  const remThc = lot.totalThcMg !== null ? lot.totalThcMg - (deltaThc ?? 0n) : null;

  if (
    remMass === 0n &&
    (remFlower !== 0n ||
      remNonFlower !== 0n ||
      (remThc !== null && remThc !== 0n) ||
      (lot.lotStage === 'PACKAGED_RETAIL_UNIT' && lot.discreteUnits - deltaUnits !== 0))
  ) {
    throw new ProductionAndDestructionError(
      'B300_ORPHAN_SUBBALANCE',
      `Full depletion of lot "${lot.id}" would leave orphaned B300 sub-balances (flower=${remFlower.toString()}, nonFlower=${remNonFlower.toString()}, thc=${remThc?.toString() ?? 'null'}).`,
      { lotId: lot.id },
    );
  }

  return {
    netMassTenthGrams: deltaMass,
    flowerMassTenthGrams: deltaFlower,
    nonFlowerMassTenthGrams: deltaNonFlower,
    totalThcMg: deltaThc,
    discreteUnits: deltaUnits,
  };
}

function resolveAnatomicalSplit(
  netMass: bigint,
  requestedFlower: bigint | undefined,
  requestedNonFlower: bigint | undefined,
  stage: CannabisLotStage,
): { readonly flower: bigint; readonly nonFlower: bigint } {
  let flower: bigint;
  let nonFlower: bigint;

  if (requestedFlower !== undefined && requestedNonFlower !== undefined) {
    flower = requestedFlower;
    nonFlower = requestedNonFlower;
  } else if (requestedFlower !== undefined) {
    flower = requestedFlower;
    nonFlower = netMass - flower;
  } else if (requestedNonFlower !== undefined) {
    nonFlower = requestedNonFlower;
    flower = netMass - nonFlower;
  } else {
    flower = netMass;
    nonFlower = 0n;
  }

  if (flower < 0n || nonFlower < 0n || flower + nonFlower !== netMass) {
    throw new ProductionAndDestructionError(
      'B300_SUBBALANCE_REQUIRED',
      `${stage} requires non-negative flowerMassTenthGrams + nonFlowerMassTenthGrams === netMassTenthGrams (${netMass.toString()}).`,
    );
  }

  return { flower, nonFlower };
}

/**
 * Enforces stream-to-lot-stage compatibility under SOR/2025-45 & CTLS:
 * - `WHOLE_PLANTS` is restricted strictly to `PLANTS` cultivation stages.
 * - `OTHER_CANNABIS` is restricted strictly to non-plant mass/packaged stages.
 * - `CULTIVATION_WASTE` is allowed for cultivation/trim non-CTLS waste logging.
 */
export function assertDestructionStreamAllowedForLotStage(
  stream: CannabisDestructionStream,
  lotStage: CannabisLotStage,
  trackingUnit: CannabisTrackingUnit,
): void {
  const isPlantLot =
    PLANT_TRACKED_LOT_STAGES.includes(lotStage) && trackingUnit === 'PLANTS';

  if (stream === 'WHOLE_PLANTS' && !isPlantLot) {
    throw new ProductionAndDestructionError(
      'INVALID_DESTRUCTION_STREAM_FOR_LOT_STAGE',
      `WHOLE_PLANTS destruction is only permitted on plant-tracked cultivation lots (got ${lotStage} / ${trackingUnit}).`,
      { stream, lotStage, trackingUnit },
    );
  }

  if (stream === 'OTHER_CANNABIS' && isPlantLot) {
    throw new ProductionAndDestructionError(
      'INVALID_DESTRUCTION_STREAM_FOR_LOT_STAGE',
      `OTHER_CANNABIS destruction is not permitted on plant-tracked cultivation lots (${lotStage}); use WHOLE_PLANTS or CULTIVATION_WASTE.`,
      { stream, lotStage, trackingUnit },
    );
  }
}

/**
 * Computes exact integer Health Canada *Cannabis Regulations* Schedule 3
 * dried-equivalent mass in tenth-grams (`0.1 g`) per `ProductionRunInput`:
 * - `FRESH_HARVEST`: conservative ceiling division `(mass + 4n) / 5n` (`5 g` fresh = `1 g` dried)
 * - `DRIED_FLOWER`, `TRIM_BIOMASS`, anatomical `PACKAGED_RETAIL_UNIT`: `1:1`
 * - Concentrates / extracts / extract `PACKAGED_RETAIL_UNIT`: `4x`
 */
export function computeSchedule3DriedEquivTenthGrams(params: {
  readonly lotStage: CannabisLotStage;
  readonly consumedMassTenthGrams: bigint;
  readonly consumedTotalThcMg: bigint | null;
  readonly lotTotalThcMg: bigint | null;
  readonly ctlsReportingCategory?: CtlsReportingClass | null;
}): {
  readonly driedEquivalentMassTenthGrams: bigint;
  readonly isNonPlantNonSeed: boolean;
} {
  if (PLANT_TRACKED_LOT_STAGES.includes(params.lotStage)) {
    return {
      driedEquivalentMassTenthGrams: 0n,
      isNonPlantNonSeed: false,
    };
  }

  if (params.lotStage === 'FRESH_HARVEST') {
    const mass = params.consumedMassTenthGrams;
    return {
      driedEquivalentMassTenthGrams: mass === 0n ? 0n : (mass + 4n) / 5n,
      isNonPlantNonSeed: true,
    };
  }

  if (params.lotStage === 'DRIED_FLOWER' || params.lotStage === 'TRIM_BIOMASS') {
    return {
      driedEquivalentMassTenthGrams: params.consumedMassTenthGrams,
      isNonPlantNonSeed: true,
    };
  }

  if (EXTRACT_LOT_STAGES.has(params.lotStage)) {
    return {
      driedEquivalentMassTenthGrams: params.consumedMassTenthGrams * 4n,
      isNonPlantNonSeed: true,
    };
  }

  // PACKAGED_RETAIL_UNIT
  const isExtractPackaged =
    params.ctlsReportingCategory === 'PACKAGED_EXTRACTS_AND_OTHER' ||
    (params.consumedTotalThcMg !== null && params.consumedTotalThcMg > 0n) ||
    (params.lotTotalThcMg !== null && params.lotTotalThcMg > 0n);

  return {
    driedEquivalentMassTenthGrams: isExtractPackaged
      ? params.consumedMassTenthGrams * 4n
      : params.consumedMassTenthGrams,
    isNonPlantNonSeed: true,
  };
}

/**
 * Derives common non-null `roomCode` across a set of input lots.
 * Returns `null` when empty or when inputs span multiple/unassigned rooms.
 */
export function deriveCommonInputRoomCode(
  inputRoomCodes: readonly (string | null | undefined)[],
): string | null {
  if (inputRoomCodes.length === 0) {
    return null;
  }
  const normalized = inputRoomCodes.map((code) =>
    typeof code === 'string' && code.trim().length > 0 ? code.trim() : null,
  );
  const first = normalized[0];
  if (!first) {
    return null;
  }
  return normalized.every((code) => code === first) ? first : null;
}

export function resolveHarvestIntakeRoomCode(params: {
  readonly requestedRoomCode?: string;
  readonly parentLotRoomCode?: string | null;
  readonly destinationContainerCode: string;
}): {
  readonly roomCode: string;
  readonly source: RoomCodeProvenanceSource;
} {
  if (params.requestedRoomCode !== undefined) {
    const resolved = resolveLotRoomCode({
      mode: 'CREATE',
      requestedRoomCode: params.requestedRoomCode,
      destinationContainerCode: params.destinationContainerCode,
    });
    return {
      roomCode: resolved,
      source: 'EXPLICIT_REQUESTED',
    };
  }

  if (
    typeof params.parentLotRoomCode === 'string' &&
    params.parentLotRoomCode.trim().length > 0
  ) {
    return {
      roomCode: params.parentLotRoomCode.trim(),
      source: 'INHERITED_FROM_SOURCE_LOT',
    };
  }

  return {
    roomCode: resolveLotRoomCode({
      mode: 'CREATE',
      requestedRoomCode: undefined,
      destinationContainerCode: params.destinationContainerCode,
    }),
    source: 'LOCATION_CONTAINER_FALLBACK',
  };
}

/**
 * Resolves output `roomCode` without allowing curing vault container codes
 * (e.g. `'CURE'`) to overwrite grow-room origin (`'ROOM_124'`).
 */
export function resolveProductionOutputRoomCode(params: {
  readonly requestedRoomCode?: string | null;
  readonly inputRoomCodes: readonly (string | null | undefined)[];
}): {
  readonly roomCode: string | null;
  readonly source: RoomCodeProvenanceSource;
} {
  if (
    typeof params.requestedRoomCode === 'string' &&
    params.requestedRoomCode.trim().length > 0
  ) {
    return {
      roomCode: params.requestedRoomCode.trim(),
      source: 'EXPLICIT_REQUESTED',
    };
  }

  const common = deriveCommonInputRoomCode(params.inputRoomCodes);
  if (common !== null) {
    return {
      roomCode: common,
      source: 'INHERITED_FROM_SOURCE_LOT',
    };
  }

  return {
    roomCode: null,
    source: 'UNASSIGNED_MULTI_ROOM',
  };
}

export function deriveIssue24ReceiptAuditId(
  organizationId: string,
  idempotencyKey: string,
): string {
  if (!isValidUuid(organizationId) || !isValidUuid(idempotencyKey)) {
    throw new ProductionAndDestructionError(
      'INVALID_PRODUCTION_INPUT',
      'organizationId and idempotencyKey must be valid UUIDs.',
    );
  }
  const digest = createHash('sha256')
    .update(
      `${ISSUE24_COMMAND_RECEIPT_NAMESPACE}:${organizationId.toLowerCase()}:${idempotencyKey.toLowerCase()}`,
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

export function computeIssue24CommandFingerprint(params: {
  readonly organizationId: string;
  readonly actorUserId: string;
  readonly action: ProductionAndDestructionCommandAction;
  readonly payload: Record<string, unknown>;
}): string {
  const canonical = JSON.stringify(
    canonicalizeJsonValue({
      schemaVersion: PRODUCTION_AND_DESTRUCTION_RECEIPT_SCHEMA_VERSION,
      organizationId: params.organizationId.toLowerCase(),
      actorUserId: params.actorUserId.toLowerCase(),
      action: params.action,
      payload: params.payload,
    }),
  );
  return createHash('sha256').update(canonical).digest('hex');
}

export interface StoredIssue24CommandReceipt {
  readonly auditLogId: string;
  readonly schemaVersion: number;
  readonly idempotencyKey: string;
  readonly action: ProductionAndDestructionCommandAction;
  readonly commandFingerprint: string;
  readonly result: Record<string, unknown>;
}

export function parseIssue24ReceiptNextState(
  auditLogId: string,
  nextState: unknown,
): StoredIssue24CommandReceipt | null {
  if (!nextState || typeof nextState !== 'object' || Array.isArray(nextState)) {
    return null;
  }
  const receipt = (nextState as Record<string, unknown>).commandReceipt;
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) {
    return null;
  }
  const r = receipt as Record<string, unknown>;
  if (
    r.schemaVersion !== PRODUCTION_AND_DESTRUCTION_RECEIPT_SCHEMA_VERSION ||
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
    action: r.action as ProductionAndDestructionCommandAction,
    commandFingerprint: r.commandFingerprint,
    result: r.result as Record<string, unknown>,
  };
}

export function deriveScopedProductionCanonicalKey(
  organizationId: string,
  scope: string,
  clientIdempotencyKey: string,
  suffix?: string,
): string {
  const base = `${organizationId.toLowerCase()}:${scope}:${clientIdempotencyKey.toLowerCase()}`;
  return suffix ? `${base}:${suffix.toLowerCase()}` : base;
}

export function normalizeAttestationStatement(
  raw: string | null | undefined,
): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function formatKgFromTenthGramsString(value: bigint): string {
  return formatTenthGramsAsKg(value);
}

export const TENTH_GRAMS_PER_KG_CONST = TENTH_GRAMS_PER_KG;

// ============================================================================
// Internal Repository Records & Ports
// ============================================================================

export interface LockedProductionLotRecord {
  readonly id: string;
  readonly organizationId: string;
  readonly lotBarcode: string;
  readonly strainId: string;
  readonly strainName: string;
  readonly parentMotherLotId: string | null;
  readonly lotStage: CannabisLotStage;
  readonly trackingUnit: CannabisTrackingUnit;
  readonly discreteUnits: number;
  readonly netMassTenthGrams: bigint;
  readonly flowerMassTenthGrams: bigint;
  readonly nonFlowerMassTenthGrams: bigint;
  readonly totalThcMg: bigint | null;
  readonly isGrownOnSite: boolean;
  readonly roomCode: string | null;
  readonly storageLocationId: string | null;
  readonly locationBarcode: string | null;
  readonly complianceHold: boolean;
  readonly nncpNoticeId: string | null;
  readonly version: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface LockedProductionStorageLocation extends ZoningLocationSnapshot {
  readonly siteCode: string;
  readonly zoneCode: string;
  readonly containerCode: string;
}

export interface ProductionRunInputRecord {
  readonly id: string;
  readonly organizationId: string;
  readonly productionRunId: string;
  readonly sourceLotId: string;
  readonly sourceLotBarcode: string;
  readonly sourceLotStage: CannabisLotStage;
  readonly strainName: string;
  readonly sourceRoomCode: string | null;
  readonly sourceIsGrownOnSite: boolean;
  readonly sourceLotTotalThcMg: bigint | null;
  readonly consumedMassTenthGrams: bigint;
  readonly consumedFlowerMassTenthGrams: bigint;
  readonly consumedNonFlowerMassTenthGrams: bigint;
  readonly consumedDiscreteUnits: number;
  readonly consumedTotalThcMg: bigint | null;
}

export interface ProductionRunOutputRecord {
  readonly id: string;
  readonly organizationId: string;
  readonly productionRunId: string;
  readonly outputLotId: string;
  readonly outputLotBarcode: string;
  readonly outputLotStage: CannabisLotStage;
  readonly strainName: string;
  readonly outputRoomCode: string | null;
  readonly outputIsGrownOnSite: boolean;
  readonly outputComplianceHold: boolean;
  readonly yieldedMassTenthGrams: bigint;
  readonly yieldedFlowerMassTenthGrams: bigint;
  readonly yieldedNonFlowerMassTenthGrams: bigint;
  readonly yieldedDiscreteUnits: number;
  readonly yieldedTotalThcMg: bigint | null;
}

export interface CanonicalEventRecord {
  readonly id: string;
  readonly organizationId: string;
  readonly cannabisLotId: string;
  readonly lotBarcode: string;
  readonly productionRunId: string | null;
  readonly destructionLogId: string | null;
  readonly eventType: CanonicalCannabisEventType;
  readonly ctlsReportingCategory: CtlsReportingClass;
  readonly netMassTenthGrams: bigint;
  readonly flowerMassTenthGrams: bigint;
  readonly nonFlowerMassTenthGrams: bigint;
  readonly discreteUnits: number;
  readonly totalThcMg: bigint | null;
  readonly reversesCanonicalEventId: string | null;
  readonly reasonNote: string | null;
  readonly recordedByUserId: string;
  readonly idempotencyKey: string;
  readonly occurredAt: Date;
}

export interface ProductionRunRecord {
  readonly id: string;
  readonly organizationId: string;
  readonly runNumber: string;
  readonly runType: CannabisRunType;
  readonly status: CannabisProductionRunStatus;
  readonly totalInputMassTenthGrams: bigint;
  readonly totalOutputMassTenthGrams: bigint;
  readonly processLossMassTenthGrams: bigint;
  readonly destroyedByproductMassTenthGrams: bigint;
  readonly unaccountedVarianceTenthGrams: bigint;
  readonly variancePercentage: string;
  readonly requiresQapVarianceReview: boolean;
  readonly qapVarianceReasonNote: string | null;
  readonly executedByUserId: string;
  readonly verifiedByQapUserId: string | null;
  readonly voidReason: string | null;
  readonly voidedAt: Date | null;
  readonly reversesProductionRunId: string | null;
  readonly startedAt: Date;
  readonly completedAt: Date | null;
  readonly inputs: readonly ProductionRunInputRecord[];
  readonly outputs: readonly ProductionRunOutputRecord[];
  readonly canonicalEvents: readonly CanonicalEventRecord[];
}

export interface CannabisDestructionLogRecord {
  readonly id: string;
  readonly organizationId: string;
  readonly lotId: string;
  readonly lotBarcode: string;
  readonly lotStage: CannabisLotStage;
  readonly strainName: string;
  readonly destructionStream: CannabisDestructionStream;
  readonly destroyedNetMassTenthGrams: bigint | null;
  readonly destroyedPlantCount: number | null;
  readonly destructionReason: string;
  readonly destructionMethod: string;
  readonly attestationStatement: string | null;
  readonly evidencePhotoStorageKey: string | null;
  readonly primaryUserId: string;
  readonly witnessUserId: string | null;
  readonly secondWitnessUserId: string | null;
  readonly destroyedAt: Date;
  readonly canonicalEventId: string | null;
  readonly ctlsReportingCategory: CtlsReportingClass | null;
}

export interface ActiveMemberInfo {
  readonly userId: string;
  readonly fullName: string;
  readonly role: UserRole;
  readonly userIsActive: boolean;
  readonly membershipIsActive: boolean;
}

export interface ProductionAndDestructionTx {
  acquireFinalizationAdvisoryLock(organizationId: string): Promise<void>;
  readOrganizationRecord(organizationId: string): Promise<{
    readonly organizationId: string;
    readonly name: string;
    readonly policyConfigJson: unknown;
  } | null>;
  findCommandReceipt(
    organizationId: string,
    receiptAuditId: string,
  ): Promise<StoredIssue24CommandReceipt | null>;
  findCanonicalEventByIdempotencyKey(
    organizationId: string,
    idempotencyKey: string,
  ): Promise<{ readonly id: string } | null>;
  findCustodyEventByIdempotencyKey(
    organizationId: string,
    idempotencyKey: string,
  ): Promise<{ readonly id: string } | null>;

  listStrains(organizationId: string): Promise<readonly ProductionStrainSummary[]>;
  findStrainById(
    organizationId: string,
    strainId: string,
  ): Promise<ProductionStrainSummary | null>;
  listCannabisLocations(
    organizationId: string,
  ): Promise<readonly ProductionLocationSummary[]>;
  findStorageLocationForUpdate(
    organizationId: string,
    lookup: {
      readonly storageLocationId?: string;
      readonly locationBarcode?: string;
    },
  ): Promise<LockedProductionStorageLocation | null>;

  listLots(organizationId: string): Promise<readonly LockedProductionLotRecord[]>;
  findLotById(
    organizationId: string,
    lotId: string,
  ): Promise<LockedProductionLotRecord | null>;
  findLotForUpdate(
    organizationId: string,
    lookup: {
      readonly lotId?: string;
      readonly lotBarcode?: string;
    },
  ): Promise<LockedProductionLotRecord | null>;
  lockLotsForUpdateByIds(
    organizationId: string,
    lotIds: readonly string[],
  ): Promise<readonly LockedProductionLotRecord[]>;

  createLot(input: {
    readonly id: string;
    readonly organizationId: string;
    readonly lotBarcode: string;
    readonly strainId: string;
    readonly parentMotherLotId: string | null;
    readonly lotStage: CannabisLotStage;
    readonly roomCode: string | null;
    readonly trackingUnit: CannabisTrackingUnit;
    readonly discreteUnits: number;
    readonly netMassTenthGrams: bigint;
    readonly flowerMassTenthGrams: bigint;
    readonly nonFlowerMassTenthGrams: bigint;
    readonly totalThcMg: bigint | null;
    readonly isGrownOnSite: boolean;
    readonly nncpNoticeId: string | null;
    readonly storageLocationId: string;
    readonly complianceHold: boolean;
  }): Promise<LockedProductionLotRecord>;

  updateLotBalancesAndFlags(input: {
    readonly organizationId: string;
    readonly lotId: string;
    readonly expectedVersion: number;
    readonly discreteUnits: number;
    readonly netMassTenthGrams: bigint;
    readonly flowerMassTenthGrams: bigint;
    readonly nonFlowerMassTenthGrams: bigint;
    readonly totalThcMg: bigint | null;
    readonly isGrownOnSite: boolean;
    readonly roomCode: string | null;
    readonly complianceHold: boolean;
  }): Promise<LockedProductionLotRecord>;

  findLotEstablishedCtlsCategories(
    organizationId: string,
    lotIds: readonly string[],
  ): Promise<ReadonlyMap<string, CtlsReportingClass>>;

  listProductionRuns(
    organizationId: string,
  ): Promise<readonly ProductionRunRecord[]>;
  findProductionRunById(
    organizationId: string,
    productionRunId: string,
  ): Promise<ProductionRunRecord | null>;
  findProductionRunForUpdate(
    organizationId: string,
    productionRunId: string,
  ): Promise<ProductionRunRecord | null>;
  listFinalizedRunsInCalendarYear(
    organizationId: string,
    calendarYear: number,
  ): Promise<readonly ProductionRunRecord[]>;

  createProductionRun(input: {
    readonly id: string;
    readonly organizationId: string;
    readonly runNumber: string;
    readonly runType: CannabisRunType;
    readonly executedByUserId: string;
    readonly reversesProductionRunId: string | null;
    readonly startedAt: Date;
  }): Promise<ProductionRunRecord>;

  startProductionRun(input: {
    readonly organizationId: string;
    readonly productionRunId: string;
    readonly startedAt: Date;
  }): Promise<ProductionRunRecord>;

  upsertProductionRunInput(input: {
    readonly id: string;
    readonly organizationId: string;
    readonly productionRunId: string;
    readonly sourceLotId: string;
    readonly consumedMassTenthGrams: bigint;
    readonly consumedFlowerMassTenthGrams: bigint;
    readonly consumedNonFlowerMassTenthGrams: bigint;
    readonly consumedDiscreteUnits: number;
    readonly consumedTotalThcMg: bigint | null;
  }): Promise<void>;

  deleteProductionRunInput(input: {
    readonly organizationId: string;
    readonly productionRunId: string;
    readonly sourceLotId: string;
  }): Promise<boolean>;

  upsertProductionRunOutput(input: {
    readonly id: string;
    readonly organizationId: string;
    readonly productionRunId: string;
    readonly outputLotId: string;
    readonly yieldedMassTenthGrams: bigint;
    readonly yieldedFlowerMassTenthGrams: bigint;
    readonly yieldedNonFlowerMassTenthGrams: bigint;
    readonly yieldedDiscreteUnits: number;
    readonly yieldedTotalThcMg: bigint | null;
  }): Promise<void>;

  deleteProductionRunOutput(input: {
    readonly organizationId: string;
    readonly productionRunId: string;
    readonly outputLotId: string;
  }): Promise<boolean>;

  updateProductionRunCachedTotals(input: {
    readonly organizationId: string;
    readonly productionRunId: string;
    readonly totalInputMassTenthGrams: bigint;
    readonly totalOutputMassTenthGrams: bigint;
  }): Promise<void>;

  voidProductionRun(input: {
    readonly organizationId: string;
    readonly productionRunId: string;
    readonly voidReason: string;
    readonly voidedAt: Date;
  }): Promise<ProductionRunRecord>;

  finalizeProductionRun(input: {
    readonly organizationId: string;
    readonly productionRunId: string;
    readonly totalInputMassTenthGrams: bigint;
    readonly totalOutputMassTenthGrams: bigint;
    readonly processLossMassTenthGrams: bigint;
    readonly destroyedByproductMassTenthGrams: bigint;
    readonly unaccountedVarianceTenthGrams: bigint;
    readonly variancePercentage: string;
    readonly requiresQapVarianceReview: boolean;
    readonly qapVarianceReasonNote: string | null;
    readonly verifiedByQapUserId: string | null;
    readonly completedAt: Date;
  }): Promise<ProductionRunRecord>;

  findCanonicalEventById(
    organizationId: string,
    eventId: string,
  ): Promise<CanonicalEventRecord | null>;

  createCanonicalInventoryEvent(input: {
    readonly id: string;
    readonly organizationId: string;
    readonly cannabisLotId: string;
    readonly productionRunId: string | null;
    readonly destructionLogId: string | null;
    readonly eventType: CanonicalCannabisEventType;
    readonly ctlsReportingCategory: CtlsReportingClass;
    readonly netMassTenthGrams: bigint;
    readonly flowerMassTenthGrams: bigint;
    readonly nonFlowerMassTenthGrams: bigint;
    readonly discreteUnits: number;
    readonly totalThcMg: bigint | null;
    readonly reversesCanonicalEventId: string | null;
    readonly reasonNote: string | null;
    readonly recordedByUserId: string;
    readonly idempotencyKey: string;
    readonly occurredAt: Date;
  }): Promise<CanonicalEventRecord>;

  createCustodyEvent(input: {
    readonly id: string;
    readonly organizationId: string;
    readonly cannabisLotId: string;
    readonly actorUserId: string;
    readonly idempotencyKey: string;
    readonly fromLocationBarcode: string | null;
    readonly toLocationBarcode: string;
    readonly expectedVersion: number;
    readonly complianceWarnings: readonly string[];
    readonly deviceTimestamp: Date;
  }): Promise<{ readonly id: string }>;

  findReversalRunReasonNotes(
    organizationId: string,
    runIds: readonly string[],
  ): Promise<ReadonlyMap<string, string>>;

  findActiveOrganizationMember(
    organizationId: string,
    userId: string,
  ): Promise<ActiveMemberInfo | null>;
  listActiveOrganizationMembers(
    organizationId: string,
  ): Promise<readonly ActiveMemberInfo[]>;

  listDestructionLogs(
    organizationId: string,
  ): Promise<readonly CannabisDestructionLogRecord[]>;
  createDestructionLog(input: {
    readonly id: string;
    readonly organizationId: string;
    readonly lotId: string;
    readonly destructionStream: CannabisDestructionStream;
    readonly destroyedNetMassTenthGrams: bigint | null;
    readonly destroyedPlantCount: number | null;
    readonly destructionReason: string;
    readonly destructionMethod: string;
    readonly attestationStatement: string | null;
    readonly evidencePhotoStorageKey: string | null;
    readonly primaryUserId: string;
    readonly witnessUserId: string | null;
    readonly secondWitnessUserId: string | null;
    readonly destroyedAt: Date;
  }): Promise<CannabisDestructionLogRecord>;

  createAuditLog(input: {
    readonly id: string;
    readonly organizationId: string;
    readonly actorUserId: string;
    readonly entityType: string;
    readonly entityId: string;
    readonly action: string;
    readonly previousState: Record<string, unknown> | null;
    readonly nextState: Record<string, unknown>;
    readonly createdAt?: Date;
  }): Promise<{ readonly id: string }>;
}

export interface ProductionAndDestructionRepository {
  withTenantTransaction<T>(
    ctx: TenantExecutionContext,
    fn: (tx: ProductionAndDestructionTx) => Promise<T>,
  ): Promise<T>;
}

// ============================================================================
// DTO Mappers
// ============================================================================

export function mapLotRecordToProductionSummary(
  row: LockedProductionLotRecord,
  ctlsReportingCategory: CtlsReportingClass | null,
): ProductionLotSummary {
  return {
    id: row.id,
    organizationId: row.organizationId,
    lotBarcode: row.lotBarcode,
    strainId: row.strainId,
    strainName: row.strainName,
    parentMotherLotId: row.parentMotherLotId,
    lotStage: row.lotStage,
    trackingUnit: row.trackingUnit,
    discreteUnits: row.discreteUnits,
    netMassTenthGrams: row.netMassTenthGrams.toString(),
    netMassKg: formatTenthGramsAsKg(row.netMassTenthGrams),
    flowerMassTenthGrams: row.flowerMassTenthGrams.toString(),
    nonFlowerMassTenthGrams: row.nonFlowerMassTenthGrams.toString(),
    totalThcMg: row.totalThcMg !== null ? row.totalThcMg.toString() : null,
    isGrownOnSite: row.isGrownOnSite,
    roomCode: row.roomCode,
    storageLocationId: row.storageLocationId,
    locationBarcode: row.locationBarcode,
    complianceHold: row.complianceHold,
    nncpNoticeId: row.nncpNoticeId,
    ctlsReportingCategory,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function mapCanonicalEventToSummary(
  row: CanonicalEventRecord,
): CanonicalInventoryEventSummary {
  return {
    id: row.id,
    organizationId: row.organizationId,
    cannabisLotId: row.cannabisLotId,
    lotBarcode: row.lotBarcode,
    productionRunId: row.productionRunId,
    destructionLogId: row.destructionLogId,
    eventType: row.eventType,
    ctlsReportingCategory: row.ctlsReportingCategory,
    netMassTenthGrams: row.netMassTenthGrams.toString(),
    flowerMassTenthGrams: row.flowerMassTenthGrams.toString(),
    nonFlowerMassTenthGrams: row.nonFlowerMassTenthGrams.toString(),
    discreteUnits: row.discreteUnits,
    totalThcMg: row.totalThcMg !== null ? row.totalThcMg.toString() : null,
    reversesCanonicalEventId: row.reversesCanonicalEventId,
    reasonNote: row.reasonNote,
    recordedByUserId: row.recordedByUserId,
    occurredAt: row.occurredAt.toISOString(),
  };
}

export function mapProductionRunRecordToSummary(
  run: ProductionRunRecord,
  lotCtlsMap: ReadonlyMap<string, CtlsReportingClass>,
  reversalReasonNote: string | null,
): ProductionRunSummary {
  const derivedOriginRoomCode = deriveCommonInputRoomCode(
    run.inputs.map((input) => input.sourceRoomCode),
  );

  return {
    id: run.id,
    organizationId: run.organizationId,
    runNumber: run.runNumber,
    runType: run.runType,
    status: run.status,
    totalInputMassTenthGrams: run.totalInputMassTenthGrams.toString(),
    totalInputMassKg: formatTenthGramsAsKg(run.totalInputMassTenthGrams),
    totalOutputMassTenthGrams: run.totalOutputMassTenthGrams.toString(),
    totalOutputMassKg: formatTenthGramsAsKg(run.totalOutputMassTenthGrams),
    processLossMassTenthGrams: run.processLossMassTenthGrams.toString(),
    destroyedByproductMassTenthGrams:
      run.destroyedByproductMassTenthGrams.toString(),
    unaccountedVarianceTenthGrams: run.unaccountedVarianceTenthGrams.toString(),
    variancePercentage: run.variancePercentage,
    requiresQapVarianceReview: run.requiresQapVarianceReview,
    qapVarianceReasonNote: run.qapVarianceReasonNote,
    executedByUserId: run.executedByUserId,
    verifiedByQapUserId: run.verifiedByQapUserId,
    voidReason: run.voidReason,
    voidedAt: run.voidedAt ? run.voidedAt.toISOString() : null,
    reversesProductionRunId: run.reversesProductionRunId,
    reversalReasonNote,
    derivedOriginRoomCode,
    startedAt: run.startedAt.toISOString(),
    completedAt: run.completedAt ? run.completedAt.toISOString() : null,
    inputs: run.inputs.map((input) => ({
      id: input.id,
      productionRunId: input.productionRunId,
      sourceLotId: input.sourceLotId,
      sourceLotBarcode: input.sourceLotBarcode,
      sourceLotStage: input.sourceLotStage,
      strainName: input.strainName,
      sourceRoomCode: input.sourceRoomCode,
      sourceIsGrownOnSite: input.sourceIsGrownOnSite,
      sourceCtlsReportingCategory:
        lotCtlsMap.get(input.sourceLotId) ?? null,
      consumedMassTenthGrams: input.consumedMassTenthGrams.toString(),
      consumedMassKg: formatTenthGramsAsKg(input.consumedMassTenthGrams),
      consumedFlowerMassTenthGrams:
        input.consumedFlowerMassTenthGrams.toString(),
      consumedNonFlowerMassTenthGrams:
        input.consumedNonFlowerMassTenthGrams.toString(),
      consumedDiscreteUnits: input.consumedDiscreteUnits,
      consumedTotalThcMg:
        input.consumedTotalThcMg !== null
          ? input.consumedTotalThcMg.toString()
          : null,
    })),
    outputs: run.outputs.map((output) => ({
      id: output.id,
      productionRunId: output.productionRunId,
      outputLotId: output.outputLotId,
      outputLotBarcode: output.outputLotBarcode,
      outputLotStage: output.outputLotStage,
      strainName: output.strainName,
      outputRoomCode: output.outputRoomCode,
      outputIsGrownOnSite: output.outputIsGrownOnSite,
      outputComplianceHold: output.outputComplianceHold,
      outputCtlsReportingCategory:
        lotCtlsMap.get(output.outputLotId) ?? null,
      yieldedMassTenthGrams: output.yieldedMassTenthGrams.toString(),
      yieldedMassKg: formatTenthGramsAsKg(output.yieldedMassTenthGrams),
      yieldedFlowerMassTenthGrams:
        output.yieldedFlowerMassTenthGrams.toString(),
      yieldedNonFlowerMassTenthGrams:
        output.yieldedNonFlowerMassTenthGrams.toString(),
      yieldedDiscreteUnits: output.yieldedDiscreteUnits,
      yieldedTotalThcMg:
        output.yieldedTotalThcMg !== null
          ? output.yieldedTotalThcMg.toString()
          : null,
    })),
    canonicalEvents: run.canonicalEvents.map(mapCanonicalEventToSummary),
  };
}

export function mapDestructionLogToSummary(
  log: CannabisDestructionLogRecord,
): CannabisDestructionLogSummary {
  return {
    id: log.id,
    organizationId: log.organizationId,
    lotId: log.lotId,
    lotBarcode: log.lotBarcode,
    lotStage: log.lotStage,
    strainName: log.strainName,
    destructionStream: log.destructionStream,
    destroyedNetMassTenthGrams:
      log.destroyedNetMassTenthGrams !== null
        ? log.destroyedNetMassTenthGrams.toString()
        : null,
    destroyedNetMassKg:
      log.destroyedNetMassTenthGrams !== null
        ? formatTenthGramsAsKg(log.destroyedNetMassTenthGrams)
        : null,
    destroyedPlantCount: log.destroyedPlantCount,
    destructionReason: log.destructionReason,
    destructionMethod: log.destructionMethod,
    attestationStatement: log.attestationStatement,
    evidencePhotoStorageKey: log.evidencePhotoStorageKey,
    primaryUserId: log.primaryUserId,
    witnessUserId: log.witnessUserId,
    secondWitnessUserId: log.secondWitnessUserId,
    destroyedAt: log.destroyedAt.toISOString(),
    canonicalEventId: log.canonicalEventId,
    ctlsReportingCategory: log.ctlsReportingCategory,
  };
}
