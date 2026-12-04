import { createHash } from 'node:crypto';
import type {
  CannabisLotStage,
  CannabisPathogenStatus,
  CannabisTrackingUnit,
  CanonicalCannabisEventType,
  LocationOperationalStatus,
  OrganizationType,
} from '@prisma/client';
import { z } from 'zod';
import {
  DomainRuleError,
  type DomainRuleErrorCode,
} from '@/core/domain';
import {
  assertCanopyWithinMicroLimit,
  evaluateCanopyUtilization,
  formatSqCmAsSqm,
  MOTHER_PATHOGEN_STATUSES,
  type MotherAdvisoryCode,
  SQM_TO_SQCM,
  STATUTORY_MICRO_CULTIVATION_MAX_CANOPY_SQCM,
} from '@/core/domain/cannabis';
import {
  GRID_PRESETS,
  type GridPreset,
  type ILabelTagPort,
  MAX_TAG_CAPTION_LENGTH,
  PUNCH_STYLES,
  type PunchStyle,
} from '@/core/ports/label-tag.port';
import type { TenantExecutionContext } from '@/infrastructure/db/tenant-transaction';
import { isValidUuid } from '@/modules/shared-ops/auth/auth.contracts';
import type { ZoningLocationSnapshot } from '@/modules/shared-ops/locations-qr/location-zoning.service';
import { validateCanonicalTagCode } from '@/modules/shared-ops/locations-qr/qr-tag-sheet-and-zpl.generator';

export const PROPAGATION_RECEIPT_SCHEMA_VERSION = 1 as const;

/**
 * Fixed RFC-4122 namespace UUID exclusively for Issue #23 (FR-CAN-01) command receipts
 * stored in `shared.AuditLog.id`.
 * Actor and action are excluded so reusing an Idempotency-Key across different actions
 * or actors within the same organization deterministically triggers 409 IDEMPOTENCY_KEY_REUSED.
 */
export const ISSUE23_COMMAND_RECEIPT_NAMESPACE =
  '23a9c1b0-4e8d-4f3a-9c7b-1d2e3f4a5b6c' as const;

export const PROPAGATION_AUDIT_ACTIONS = {
  CREATE_STRAIN: 'CANNABIS_STRAIN_CREATED',
  REGISTER_MOTHER: 'CANNABIS_MOTHER_REGISTERED',
  PROPAGATE_CLONES: 'CANNABIS_CLONES_PROPAGATED',
  UPDATE_PATHOGEN_STATUS: 'CANNABIS_MOTHER_PATHOGEN_UPDATED',
  MOVE_LOCATION: 'CANNABIS_LOT_LOCATION_MOVED',
} as const;

export const ACTIVE_CANOPY_CULTIVATION_STAGES: readonly CannabisLotStage[] = [
  'MOTHER_PLANT',
  'CLONE_TRAY',
  'VEGETATIVE_BATCH',
] as const;

export const CLONE_PROPAGATION_STAGES = [
  'CLONE_TRAY',
  'VEGETATIVE_BATCH',
] as const;

export type ClonePropagationStage = (typeof CLONE_PROPAGATION_STAGES)[number];

export type PropagationCommandAction =
  | 'create-strain'
  | 'register-mother'
  | 'propagate-clones'
  | 'update-pathogen-status'
  | 'move-location';

export type PathogenTestedAtSource =
  | 'EXPLICIT_LAB_TIMESTAMP'
  | 'SERVER_CLOCK_FALLBACK'
  | 'NONE';

export type PropagationErrorCode =
  | 'INVALID_PROPAGATION_INPUT'
  | 'ENTITY_NOT_FOUND'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'LOT_BARCODE_CONFLICT'
  | 'CONCURRENCY_CONFLICT'
  | 'STRAIN_NAME_CONFLICT'
  | 'PROPAGATION_INTEGRITY_ERROR';

export type PropagationErrorStatus = 400 | 404 | 409 | 500;

const ERROR_STATUS_BY_CODE: Readonly<
  Record<PropagationErrorCode, PropagationErrorStatus>
> = {
  INVALID_PROPAGATION_INPUT: 400,
  ENTITY_NOT_FOUND: 404,
  IDEMPOTENCY_KEY_REUSED: 409,
  LOT_BARCODE_CONFLICT: 409,
  CONCURRENCY_CONFLICT: 409,
  STRAIN_NAME_CONFLICT: 409,
  PROPAGATION_INTEGRITY_ERROR: 500,
};

/**
 * Typed fail-closed application error for FR-CAN-01 nursery propagation workflows.
 */
export class PropagationError extends Error {
  public readonly code: PropagationErrorCode;
  public readonly status: PropagationErrorStatus;
  public readonly details?: Readonly<Record<string, unknown>>;

  public constructor(
    code: PropagationErrorCode,
    message: string,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = 'PropagationError';
    this.code = code;
    this.status = ERROR_STATUS_BY_CODE[code];
    this.details = details;
  }
}

export const NewStrainInputSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    lineage: z.string().trim().max(240).nullable().optional(),
    targetThcPct: z.number().finite().min(0).max(100).nullable().optional(),
    targetTerpeneProfile: z.string().trim().max(240).nullable().optional(),
  })
  .strict();

export type NewStrainInput = z.infer<typeof NewStrainInputSchema>;

export const CreateStrainCommandSchema = z
  .object({
    action: z.literal('create-strain').optional(),
    idempotencyKey: z.string().uuid(),
    name: z.string().trim().min(1).max(120),
    lineage: z.string().trim().max(240).nullable().optional(),
    targetThcPct: z.number().finite().min(0).max(100).nullable().optional(),
    targetTerpeneProfile: z.string().trim().max(240).nullable().optional(),
  })
  .strict();

export type CreateStrainCommand = z.infer<typeof CreateStrainCommandSchema>;

export const RegisterMotherCommandSchema = z
  .object({
    action: z.literal('register-mother').optional(),
    idempotencyKey: z.string().uuid(),
    strainId: z.string().uuid().optional(),
    newStrain: NewStrainInputSchema.optional(),
    lotBarcode: z.string().optional(),
    plantCount: z.number().int().min(1).optional(),
    pathogenStatus: z.enum(MOTHER_PATHOGEN_STATUSES).optional(),
    pathogenTestedAt: z.string().nullable().optional(),
    storageLocationId: z.string().uuid().optional(),
    locationBarcode: z.string().optional(),
    roomCode: z.string().optional(),
    canopyAreaSqCm: z.number().optional(),
    areaPerTierSqCm: z.number().optional(),
    lengthCm: z.number().optional(),
    widthCm: z.number().optional(),
    stackedTierCount: z.number().optional(),
    deviceTimestamp: z.string().optional(),
    gridPreset: z.enum(GRID_PRESETS).optional(),
    punchStyle: z.enum(PUNCH_STYLES).optional(),
    dpi: z.union([z.literal(203), z.literal(300)]).optional(),
  })
  .strict();

export type RegisterMotherCommand = z.infer<typeof RegisterMotherCommandSchema>;

export const PropagateClonesCommandSchema = z
  .object({
    action: z.literal('propagate-clones').optional(),
    idempotencyKey: z.string().uuid(),
    parentMotherLotId: z.string().uuid().optional(),
    parentMotherLotBarcode: z.string().optional(),
    lotStage: z.enum(CLONE_PROPAGATION_STAGES).optional(),
    lotBarcode: z.string().optional(),
    plantCount: z.number().int().min(1),
    storageLocationId: z.string().uuid().optional(),
    locationBarcode: z.string().optional(),
    roomCode: z.string().optional(),
    canopyAreaSqCm: z.number().optional(),
    areaPerTierSqCm: z.number().optional(),
    lengthCm: z.number().optional(),
    widthCm: z.number().optional(),
    stackedTierCount: z.number().optional(),
    deviceTimestamp: z.string().optional(),
    gridPreset: z.enum(GRID_PRESETS).optional(),
    punchStyle: z.enum(PUNCH_STYLES).optional(),
    dpi: z.union([z.literal(203), z.literal(300)]).optional(),
  })
  .strict();

export type PropagateClonesCommand = z.infer<typeof PropagateClonesCommandSchema>;

export const UpdateMotherPathogenStatusCommandSchema = z
  .object({
    action: z.literal('update-pathogen-status').optional(),
    idempotencyKey: z.string().uuid(),
    lotId: z.string().uuid().optional(),
    lotBarcode: z.string().optional(),
    pathogenStatus: z.enum(MOTHER_PATHOGEN_STATUSES),
    pathogenTestedAt: z.string().nullable().optional(),
    releaseComplianceHold: z.boolean().optional(),
    reasonNote: z.string().trim().max(500).optional(),
    expectedVersion: z.number().int().min(1).optional(),
  })
  .strict();

export type UpdateMotherPathogenStatusCommand = z.infer<
  typeof UpdateMotherPathogenStatusCommandSchema
>;

export const MoveLotLocationCommandSchema = z
  .object({
    action: z.literal('move-location').optional(),
    idempotencyKey: z.string().uuid(),
    lotId: z.string().uuid().optional(),
    lotBarcode: z.string().optional(),
    storageLocationId: z.string().uuid().optional(),
    locationBarcode: z.string().optional(),
    roomCode: z.string().optional(),
    canopyAreaSqCm: z.number().nullable().optional(),
    areaPerTierSqCm: z.number().optional(),
    lengthCm: z.number().optional(),
    widthCm: z.number().optional(),
    stackedTierCount: z.number().optional(),
    expectedVersion: z.number().int().min(1).optional(),
    deviceTimestamp: z.string().optional(),
  })
  .strict();

export type MoveLotLocationCommand = z.infer<typeof MoveLotLocationCommandSchema>;

export interface CannabisStrainSummary {
  readonly id: string;
  readonly organizationId: string;
  readonly name: string;
  readonly lineage: string | null;
  readonly targetThcPct: string | null;
  readonly targetTerpeneProfile: string | null;
  readonly createdAt: string;
}

export interface CannabisLotSummary {
  readonly id: string;
  readonly organizationId: string;
  readonly lotBarcode: string;
  readonly strainId: string;
  readonly strainName: string;
  readonly parentMotherLotId: string | null;
  readonly parentMotherLotBarcode: string | null;
  readonly lotStage: CannabisLotStage;
  readonly pathogenStatus: CannabisPathogenStatus;
  readonly pathogenTestedAt: string | null;
  readonly trackingUnit: CannabisTrackingUnit;
  readonly discreteUnits: number;
  readonly canopyAreaSqCm: number | null;
  readonly canopyAreaSqmFormatted: string | null;
  readonly roomCode: string | null;
  readonly storageLocationId: string | null;
  readonly locationBarcode: string | null;
  readonly complianceHold: boolean;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PropagationLocationSummary {
  readonly id: string;
  readonly organizationId: string;
  readonly fullQrBarcode: string;
  readonly siteCode: string;
  readonly zoneCode: string;
  readonly containerCode: string;
  readonly rackCode: string;
  readonly shelfCode: string;
  readonly binCode: string;
  readonly allowedOrgType: OrganizationType;
  readonly locationOperationalStatus: LocationOperationalStatus;
}

export interface RoomCanopyBreakdown {
  readonly roomCode: string;
  readonly lotCount: number;
  readonly totalPlantCount: number;
  readonly totalAreaSqCm: number;
  readonly totalAreaSqm: number;
  readonly totalAreaSqmFormatted: string;
}

export interface ActiveCanopyMeter {
  readonly organizationId: string;
  readonly totalActiveAreaSqCm: number;
  readonly totalActiveAreaSqm: number;
  readonly totalActiveAreaSqmFormatted: string;
  readonly maxCanopySqCm: number;
  readonly maxCanopySqm: number;
  readonly remainingAreaSqCm: number;
  readonly remainingAreaSqm: number;
  readonly utilizationBps: number;
  readonly utilizationPct: number;
  readonly activeLotCount: number;
  readonly activePlantCount: number;
  readonly roomBreakdown: readonly RoomCanopyBreakdown[];
}

export interface LotLabelSpec {
  readonly code: string;
  readonly caption?: string;
  readonly subCaption?: string;
  readonly organizationLabel?: string;
  readonly gridPreset: GridPreset;
  readonly punchStyle: PunchStyle;
  readonly dpi: 203 | 300;
}

export interface LotLabelBundle {
  readonly code: string;
  readonly gridPreset: GridPreset;
  readonly punchStyle: PunchStyle;
  readonly pageCount: number;
  readonly tagCount: number;
  readonly qrSheetSvgPages: readonly string[];
  readonly qrSheetPdfBase64: string;
  readonly zpl: string;
}

export interface PropagationOverviewResult {
  readonly organizationId: string;
  readonly organizationName: string;
  readonly strains: readonly CannabisStrainSummary[];
  readonly mothers: readonly CannabisLotSummary[];
  readonly activeLots: readonly CannabisLotSummary[];
  readonly locations: readonly PropagationLocationSummary[];
  readonly canopyMeter: ActiveCanopyMeter;
}

export interface CreateStrainResult {
  readonly replayed: boolean;
  readonly strain: CannabisStrainSummary;
}

export interface RegisterMotherResult {
  readonly replayed: boolean;
  readonly lot: CannabisLotSummary;
  readonly custodyEventId: string;
  readonly canonicalInventoryEventId: string;
  readonly complianceWarnings: readonly string[];
  readonly pathogenTestedAtSource: PathogenTestedAtSource;
  readonly canopyMeter: ActiveCanopyMeter;
  readonly labels: LotLabelBundle;
}

export interface PropagateClonesResult {
  readonly replayed: boolean;
  readonly lot: CannabisLotSummary;
  readonly parentMotherLotId: string;
  readonly parentMotherLotBarcode: string;
  readonly custodyEventId: string;
  readonly canonicalInventoryEventId: string;
  readonly advisoryCodes: readonly MotherAdvisoryCode[];
  readonly warnings: readonly string[];
  readonly canopyMeter: ActiveCanopyMeter;
  readonly labels: LotLabelBundle;
}

export interface UpdateMotherPathogenStatusResult {
  readonly replayed: boolean;
  readonly lot: CannabisLotSummary;
  readonly previousPathogenStatus: CannabisPathogenStatus;
  readonly pathogenTestedAtSource: PathogenTestedAtSource;
  readonly previousComplianceHold: boolean;
}

export interface MoveLotLocationResult {
  readonly replayed: boolean;
  readonly lot: CannabisLotSummary;
  readonly previousStorageLocationId: string | null;
  readonly previousRoomCode: string | null;
  readonly custodyEventId: string;
  readonly complianceWarnings: readonly string[];
  readonly canopyMeter: ActiveCanopyMeter;
}

export interface GeneratedLotLabelResult {
  readonly format: 'pdf' | 'svg' | 'zpl';
  readonly code: string;
  readonly contentType: string;
  readonly filename: string;
  readonly bodyBytes?: Uint8Array;
  readonly bodyText?: string;
}

export interface LockedCannabisLotRecord {
  readonly id: string;
  readonly organizationId: string;
  readonly lotBarcode: string;
  readonly strainId: string;
  readonly strainName: string;
  readonly parentMotherLotId: string | null;
  readonly parentMotherLotBarcode: string | null;
  readonly lotStage: CannabisLotStage;
  readonly pathogenStatus: CannabisPathogenStatus;
  readonly pathogenTestedAt: Date | null;
  readonly trackingUnit: CannabisTrackingUnit;
  readonly discreteUnits: number;
  readonly canopyAreaSqCm: number | null;
  readonly roomCode: string | null;
  readonly storageLocationId: string | null;
  readonly locationBarcode: string | null;
  readonly complianceHold: boolean;
  readonly version: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface LockedPropagationStorageLocation extends ZoningLocationSnapshot {
  readonly siteCode: string;
  readonly zoneCode: string;
  readonly containerCode: string;
  readonly rackCode: string;
  readonly shelfCode: string;
  readonly binCode: string;
}

export interface PersistCannabisStrainInput {
  readonly id: string;
  readonly organizationId: string;
  readonly name: string;
  readonly lineage: string | null;
  readonly targetThcPct: number | null;
  readonly targetTerpeneProfile: string | null;
}

export interface PersistCannabisLotInput {
  readonly id: string;
  readonly organizationId: string;
  readonly lotBarcode: string;
  readonly strainId: string;
  readonly parentMotherLotId: string | null;
  readonly lotStage: CannabisLotStage;
  readonly pathogenStatus: CannabisPathogenStatus;
  readonly pathogenTestedAt: Date | null;
  readonly canopyAreaSqCm: number | null;
  readonly roomCode: string | null;
  readonly trackingUnit: CannabisTrackingUnit;
  readonly discreteUnits: number;
  readonly storageLocationId: string;
  readonly complianceHold: boolean;
}

export interface PersistLotCustodyEventInput {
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
}

export interface PersistCanonicalPropagationEventInput {
  readonly id: string;
  readonly organizationId: string;
  readonly cannabisLotId: string;
  readonly eventType: CanonicalCannabisEventType;
  readonly ctlsReportingCategory: string;
  readonly netMassTenthGrams: bigint;
  readonly flowerMassTenthGrams: bigint;
  readonly nonFlowerMassTenthGrams: bigint;
  readonly discreteUnits: number;
  readonly totalThcMg: bigint | null;
  readonly reasonNote: string | null;
  readonly recordedByUserId: string;
  readonly idempotencyKey: string;
  readonly occurredAt: Date;
}

export interface PersistPropagationAuditLogInput {
  readonly id: string;
  readonly organizationId: string;
  readonly actorUserId: string;
  readonly entityType: string;
  readonly entityId: string;
  readonly action: string;
  readonly previousState: Record<string, unknown> | null;
  readonly nextState: Record<string, unknown>;
}

export interface StoredPropagationCommandReceipt {
  readonly auditLogId: string;
  readonly schemaVersion: number;
  readonly idempotencyKey: string;
  readonly action: PropagationCommandAction;
  readonly commandFingerprint: string;
  readonly result: Record<string, unknown>;
}

export interface PropagationTx {
  acquireOrganizationLock(organizationId: string): Promise<void>;
  readOrganizationRecord(organizationId: string): Promise<{
    readonly organizationId: string;
    readonly name: string;
    readonly policyConfigJson: unknown;
  } | null>;
  findCommandReceipt(
    organizationId: string,
    receiptAuditId: string,
  ): Promise<StoredPropagationCommandReceipt | null>;
  findCustodyEventByIdempotencyKey(
    organizationId: string,
    idempotencyKey: string,
  ): Promise<{ readonly id: string } | null>;
  findCanonicalEventByIdempotencyKey(
    organizationId: string,
    idempotencyKey: string,
  ): Promise<{ readonly id: string } | null>;
  findStrainById(
    organizationId: string,
    strainId: string,
  ): Promise<CannabisStrainSummary | null>;
  findStrainByName(
    organizationId: string,
    name: string,
  ): Promise<CannabisStrainSummary | null>;
  listStrains(organizationId: string): Promise<readonly CannabisStrainSummary[]>;
  listCannabisLots(
    organizationId: string,
  ): Promise<readonly LockedCannabisLotRecord[]>;
  listActiveCultivationLotsForUpdate(
    organizationId: string,
  ): Promise<readonly LockedCannabisLotRecord[]>;
  listCannabisLocations(
    organizationId: string,
  ): Promise<readonly PropagationLocationSummary[]>;
  findStorageLocationForUpdate(
    organizationId: string,
    lookup: {
      readonly storageLocationId?: string;
      readonly locationBarcode?: string;
    },
  ): Promise<LockedPropagationStorageLocation | null>;
  findCannabisLotById(
    organizationId: string,
    lotId: string,
  ): Promise<LockedCannabisLotRecord | null>;
  findCannabisLotForUpdate(
    organizationId: string,
    lookup: {
      readonly lotId?: string;
      readonly lotBarcode?: string;
    },
  ): Promise<LockedCannabisLotRecord | null>;
  createStrain(
    input: PersistCannabisStrainInput,
  ): Promise<CannabisStrainSummary>;
  createLot(input: PersistCannabisLotInput): Promise<LockedCannabisLotRecord>;
  updateLotPathogenStatus(input: {
    readonly organizationId: string;
    readonly lotId: string;
    readonly pathogenStatus: CannabisPathogenStatus;
    readonly pathogenTestedAt: Date | null;
    readonly complianceHold: boolean;
    readonly expectedVersion: number;
  }): Promise<LockedCannabisLotRecord>;
  updateLotLocationAndCanopy(input: {
    readonly organizationId: string;
    readonly lotId: string;
    readonly storageLocationId: string;
    readonly roomCode: string | null;
    readonly canopyAreaSqCm: number | null;
    readonly expectedVersion: number;
  }): Promise<LockedCannabisLotRecord>;
  createCustodyEvent(
    input: PersistLotCustodyEventInput,
  ): Promise<{ readonly id: string }>;
  createCanonicalInventoryEvent(
    input: PersistCanonicalPropagationEventInput,
  ): Promise<{ readonly id: string }>;
  createAuditLog(
    input: PersistPropagationAuditLogInput,
  ): Promise<{ readonly id: string }>;
}

export interface PropagationRepository {
  withTenantTransaction<T>(
    ctx: TenantExecutionContext,
    fn: (tx: PropagationTx) => Promise<T>,
  ): Promise<T>;
}

/**
 * Generates a globally unique canonical `MOM-XXXXXXXX` barcode derived from
 * the server-minted UUIDv4 (`lotId`), preventing cross-tenant collisions under
 * global `@unique` + `FORCE RLS`.
 */
export function buildCanonicalMotherBarcode(lotId: string): string {
  const hexSuffix = lotId.replace(/-/g, '').slice(0, 8).toUpperCase();
  return `MOM-${hexSuffix}`;
}

/**
 * Generates a globally unique canonical `LOT-YYYY-XXXXXXXX` barcode derived from
 * the server-minted UUIDv4 (`lotId`), matching `validateCanonicalTagCode`.
 */
export function buildCanonicalCloneLotBarcode(
  year: number,
  lotId: string,
): string {
  const hexSuffix = lotId.replace(/-/g, '').slice(0, 8).toUpperCase();
  return `LOT-${year}-${hexSuffix}`;
}

/**
 * Deterministic printable-ASCII (`0x20..0x7E`, `<= 64` chars) caption sanitizer
 * ensuring accented strain/org names or metric symbols (`m²`, `—`, `×`) never
 * fail `QrTagSheetAndZplGenerator.validateTagCaption` (`400 LABEL_INVALID_CAPTION`).
 */
export function sanitizeAsciiTagCaption(
  raw: string | null | undefined,
  maxLength = MAX_TAG_CAPTION_LENGTH,
): string | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  const normalized = raw
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\u00B2/g, '2')
    .replace(/\u00B3/g, '3')
    .replace(/[\u2014\u2013\u2212]/g, '-')
    .replace(/\u00D7/g, 'x')
    .replace(/[\u2018\u2019\u201A]/g, "'")
    .replace(/[\u201C\u201D\u201E]/g, '"')
    .replace(/[\u00A0\u2000-\u200B\u202F\u205F\u3000]/g, ' ')
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (normalized.length === 0) {
    return undefined;
  }

  const bounded =
    normalized.length > maxLength
      ? normalized.slice(0, maxLength).trim()
      : normalized;

  return bounded.length > 0 ? bounded : undefined;
}

export function buildLotLabelBundle(
  labelTagPort: ILabelTagPort,
  spec: LotLabelSpec,
): LotLabelBundle {
  const caption = sanitizeAsciiTagCaption(spec.caption);
  const subCaption = sanitizeAsciiTagCaption(spec.subCaption);
  const organizationLabel = sanitizeAsciiTagCaption(spec.organizationLabel);

  const sheet = labelTagPort.generateLetterQrTagSheet({
    mode: 'DESCRIPTORS',
    descriptors: [
      {
        code: spec.code,
        caption,
      },
    ],
    gridPreset: spec.gridPreset,
    punchStyle: spec.punchStyle,
    organizationLabel,
  });

  const zpl = labelTagPort.generateZplLabel({
    code: spec.code,
    caption,
    subCaption,
    organizationLabel,
    dpi: spec.dpi,
  });

  return {
    code: spec.code,
    gridPreset: sheet.gridPreset,
    punchStyle: sheet.punchStyle,
    pageCount: sheet.pageCount,
    tagCount: sheet.tagCount,
    qrSheetSvgPages: sheet.svgPages,
    qrSheetPdfBase64: Buffer.from(sheet.pdfBytes).toString('base64'),
    zpl,
  };
}

export interface CanopyAreaInputFields {
  readonly canopyAreaSqCm?: number | null;
  readonly areaPerTierSqCm?: number;
  readonly lengthCm?: number;
  readonly widthCm?: number;
  readonly stackedTierCount?: number;
}

/**
 * Resolves either direct `canopyAreaSqCm` or stacked-tier geometry (`areaPerTierSqCm` /
 * `lengthCm * widthCm` * `stackedTierCount`) while rejecting mixed specifications with
 * `422 INVALID_CANOPY_AREA`.
 */
export function resolveRequestedCanopyAreaSqCm(
  input: CanopyAreaInputFields,
  organizationId: string,
  tierId: string,
): number | null | undefined {
  const hasStackedFields =
    input.areaPerTierSqCm !== undefined ||
    input.lengthCm !== undefined ||
    input.widthCm !== undefined ||
    input.stackedTierCount !== undefined;

  if (hasStackedFields) {
    if (input.canopyAreaSqCm !== undefined) {
      throw new DomainRuleError(
        'INVALID_CANOPY_AREA',
        'Cannot combine direct canopyAreaSqCm with stacked-tier geometry fields (areaPerTierSqCm, lengthCm, widthCm, stackedTierCount).',
        { tierId },
      );
    }

    const evaluation = assertCanopyWithinMicroLimit({
      organizationId,
      tiers: [
        {
          tierId,
          organizationId,
          areaPerTierSqCm: input.areaPerTierSqCm,
          lengthCm: input.lengthCm,
          widthCm: input.widthCm,
          stackedTierCount: input.stackedTierCount,
          isActive: true,
        },
      ],
    });
    return evaluation.totalActiveAreaSqCm;
  }

  if (input.canopyAreaSqCm !== undefined) {
    if (input.canopyAreaSqCm === null) {
      return null;
    }
    if (
      typeof input.canopyAreaSqCm !== 'number' ||
      !Number.isFinite(input.canopyAreaSqCm) ||
      !Number.isSafeInteger(input.canopyAreaSqCm) ||
      input.canopyAreaSqCm < 0
    ) {
      throw new DomainRuleError(
        'INVALID_CANOPY_AREA',
        'canopyAreaSqCm must be a non-negative safe integer.',
        { canopyAreaSqCm: input.canopyAreaSqCm },
      );
    }
    if (input.canopyAreaSqCm > STATUTORY_MICRO_CULTIVATION_MAX_CANOPY_SQCM) {
      throw new DomainRuleError(
        'CANOPY_LIMIT_EXCEEDED',
        `canopyAreaSqCm (${input.canopyAreaSqCm} cm²) exceeds statutory 800 m² ceiling (${STATUTORY_MICRO_CULTIVATION_MAX_CANOPY_SQCM} cm²).`,
        {
          canopyAreaSqCm: input.canopyAreaSqCm,
          maxCanopySqCm: STATUTORY_MICRO_CULTIVATION_MAX_CANOPY_SQCM,
        },
      );
    }
    return input.canopyAreaSqCm;
  }

  return undefined;
}

export function resolvePathogenTestedAt(
  status: CannabisPathogenStatus,
  rawTimestamp: string | null | undefined,
  now: Date,
): {
  readonly pathogenTestedAt: Date | null;
  readonly source: PathogenTestedAtSource;
} {
  if (status === 'UNTESTED' || status === 'PENDING_LAB') {
    if (
      rawTimestamp !== undefined &&
      rawTimestamp !== null &&
      rawTimestamp.trim().length > 0
    ) {
      throw new PropagationError(
        'INVALID_PROPAGATION_INPUT',
        `pathogenTestedAt must be null or omitted when pathogenStatus is "${status}".`,
      );
    }
    return {
      pathogenTestedAt: null,
      source: 'NONE',
    };
  }

  if (rawTimestamp !== undefined && rawTimestamp !== null) {
    const trimmed = rawTimestamp.trim();
    if (trimmed.length === 0) {
      throw new PropagationError(
        'INVALID_PROPAGATION_INPUT',
        'pathogenTestedAt cannot be an empty string when provided.',
      );
    }
    const parsed = new Date(trimmed);
    if (Number.isNaN(parsed.getTime())) {
      throw new PropagationError(
        'INVALID_PROPAGATION_INPUT',
        'pathogenTestedAt must be a valid ISO-8601 timestamp.',
      );
    }
    return {
      pathogenTestedAt: parsed,
      source: 'EXPLICIT_LAB_TIMESTAMP',
    };
  }

  return {
    pathogenTestedAt: now,
    source: 'SERVER_CLOCK_FALLBACK',
  };
}

export function resolveLotRoomCode(params: {
  readonly mode: 'CREATE' | 'MOVE';
  readonly requestedRoomCode: string | undefined;
  readonly destinationContainerCode: string;
  readonly destinationChanged?: boolean;
  readonly existingRoomCode?: string | null;
}): string {
  if (params.requestedRoomCode !== undefined) {
    const trimmed = params.requestedRoomCode.trim();
    if (trimmed.length === 0 || trimmed.length > 64) {
      throw new PropagationError(
        'INVALID_PROPAGATION_INPUT',
        'roomCode must be between 1 and 64 characters when provided.',
      );
    }
    return trimmed;
  }

  if (params.mode === 'CREATE' || params.destinationChanged) {
    return params.destinationContainerCode;
  }

  return params.existingRoomCode ?? params.destinationContainerCode;
}

export function resolveCanonicalLotBarcodeInput(
  rawBarcode: string | undefined,
  defaultBarcode: string,
): string {
  if (rawBarcode === undefined) {
    return defaultBarcode;
  }
  const trimmed = rawBarcode.trim().toUpperCase();
  try {
    return validateCanonicalTagCode(trimmed);
  } catch (err) {
    const msg =
      err instanceof Error ? err.message : 'Invalid canonical lot barcode.';
    throw new PropagationError('INVALID_PROPAGATION_INPUT', msg);
  }
}

export function computeActiveCanopyMeter(params: {
  readonly organizationId: string;
  readonly lots: readonly LockedCannabisLotRecord[];
  readonly maxCanopySqCm?: number;
}): ActiveCanopyMeter {
  const maxCanopySqCm =
    params.maxCanopySqCm ?? STATUTORY_MICRO_CULTIVATION_MAX_CANOPY_SQCM;

  const activeCultivationLots = params.lots.filter(
    (lot) =>
      ACTIVE_CANOPY_CULTIVATION_STAGES.includes(lot.lotStage) &&
      lot.discreteUnits > 0,
  );

  const canopyEvaluation = evaluateCanopyUtilization(
    {
      organizationId: params.organizationId,
      tiers: activeCultivationLots
        .filter((lot) => lot.canopyAreaSqCm !== null && lot.canopyAreaSqCm > 0)
        .map((lot) => ({
          tierId: lot.id,
          organizationId: params.organizationId,
          roomCode: lot.roomCode,
          areaPerTierSqCm: lot.canopyAreaSqCm!,
          stackedTierCount: 1,
          isActive: true,
        })),
    },
    { maxCanopySqCm },
  );

  const byRoom = new Map<
    string,
    { lotCount: number; totalPlantCount: number; totalAreaSqCm: number }
  >();

  let activePlantCount = 0;
  for (const lot of activeCultivationLots) {
    activePlantCount += lot.discreteUnits;
    const room = lot.roomCode?.trim() || 'UNASSIGNED';
    const current = byRoom.get(room) ?? {
      lotCount: 0,
      totalPlantCount: 0,
      totalAreaSqCm: 0,
    };
    current.lotCount += 1;
    current.totalPlantCount += lot.discreteUnits;
    current.totalAreaSqCm += lot.canopyAreaSqCm ?? 0;
    byRoom.set(room, current);
  }

  const roomBreakdown: RoomCanopyBreakdown[] = [...byRoom.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([roomCode, agg]) => ({
      roomCode,
      lotCount: agg.lotCount,
      totalPlantCount: agg.totalPlantCount,
      totalAreaSqCm: agg.totalAreaSqCm,
      totalAreaSqm: agg.totalAreaSqCm / SQM_TO_SQCM,
      totalAreaSqmFormatted: formatSqCmAsSqm(agg.totalAreaSqCm),
    }));

  return {
    organizationId: canopyEvaluation.organizationId,
    totalActiveAreaSqCm: canopyEvaluation.totalActiveAreaSqCm,
    totalActiveAreaSqm: canopyEvaluation.totalActiveAreaSqm,
    totalActiveAreaSqmFormatted: canopyEvaluation.totalActiveAreaSqmFormatted,
    maxCanopySqCm: canopyEvaluation.maxCanopySqCm,
    maxCanopySqm: canopyEvaluation.maxCanopySqm,
    remainingAreaSqCm: canopyEvaluation.remainingAreaSqCm,
    remainingAreaSqm: canopyEvaluation.remainingAreaSqm,
    utilizationBps: canopyEvaluation.utilizationBps,
    utilizationPct: canopyEvaluation.utilizationPct,
    activeLotCount: activeCultivationLots.length,
    activePlantCount,
    roomBreakdown,
  };
}

export function mapLotRecordToSummary(
  row: LockedCannabisLotRecord,
): CannabisLotSummary {
  return {
    id: row.id,
    organizationId: row.organizationId,
    lotBarcode: row.lotBarcode,
    strainId: row.strainId,
    strainName: row.strainName,
    parentMotherLotId: row.parentMotherLotId,
    parentMotherLotBarcode: row.parentMotherLotBarcode,
    lotStage: row.lotStage,
    pathogenStatus: row.pathogenStatus,
    pathogenTestedAt: row.pathogenTestedAt
      ? row.pathogenTestedAt.toISOString()
      : null,
    trackingUnit: row.trackingUnit,
    discreteUnits: row.discreteUnits,
    canopyAreaSqCm: row.canopyAreaSqCm,
    canopyAreaSqmFormatted:
      row.canopyAreaSqCm !== null ? formatSqCmAsSqm(row.canopyAreaSqCm) : null,
    roomCode: row.roomCode,
    storageLocationId: row.storageLocationId,
    locationBarcode: row.locationBarcode,
    complianceHold: row.complianceHold,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function deriveCommandReceiptAuditId(
  organizationId: string,
  idempotencyKey: string,
): string {
  if (!isValidUuid(organizationId) || !isValidUuid(idempotencyKey)) {
    throw new PropagationError(
      'INVALID_PROPAGATION_INPUT',
      'organizationId and idempotencyKey must be valid UUIDs.',
    );
  }
  const digest = createHash('sha256')
    .update(
      `${ISSUE23_COMMAND_RECEIPT_NAMESPACE}:${organizationId.toLowerCase()}:${idempotencyKey.toLowerCase()}`,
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

export function computePropagationCommandFingerprint(params: {
  readonly organizationId: string;
  readonly actorUserId: string;
  readonly action: PropagationCommandAction;
  readonly payload: Record<string, unknown>;
}): string {
  const canonical = JSON.stringify(
    canonicalizeJsonValue({
      schemaVersion: PROPAGATION_RECEIPT_SCHEMA_VERSION,
      organizationId: params.organizationId.toLowerCase(),
      actorUserId: params.actorUserId.toLowerCase(),
      action: params.action,
      payload: params.payload,
    }),
  );
  return createHash('sha256').update(canonical).digest('hex');
}

export function parsePropagationReceiptNextState(
  auditLogId: string,
  nextState: unknown,
): StoredPropagationCommandReceipt | null {
  if (!nextState || typeof nextState !== 'object' || Array.isArray(nextState)) {
    return null;
  }
  const receipt = (nextState as Record<string, unknown>).commandReceipt;
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) {
    return null;
  }
  const r = receipt as Record<string, unknown>;
  if (
    r.schemaVersion !== PROPAGATION_RECEIPT_SCHEMA_VERSION ||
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
    action: r.action as PropagationCommandAction,
    commandFingerprint: r.commandFingerprint,
    result: r.result as Record<string, unknown>,
  };
}

export function deriveScopedCanonicalEventIdempotencyKey(
  organizationId: string,
  clientIdempotencyKey: string,
): string {
  return `${organizationId.toLowerCase()}:PROPAGATION_SPAWN:${clientIdempotencyKey.toLowerCase()}`;
}

export function isDomainRuleBlockingCode(
  err: unknown,
  code: DomainRuleErrorCode,
): boolean {
  return err instanceof DomainRuleError && err.code === code;
}
