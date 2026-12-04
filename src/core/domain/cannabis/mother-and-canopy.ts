import type { CannabisLotStage } from '@prisma/client';
import {
  type ComplianceBoundaryKind,
  type DomainRuleErrorCode,
  DomainRuleError,
  assertNonEmptyTrimmedString,
  bigIntToSafeNumber,
  divideBigIntHalfUp,
  isNonEmptyTrimmedString,
} from '../domain-primitives';

export const MOTHER_PATHOGEN_STATUSES = [
  'UNTESTED',
  'PENDING_LAB',
  'CLEAN',
  'QUARANTINED_POSITIVE',
] as const;

export type MotherPathogenStatus = (typeof MOTHER_PATHOGEN_STATUSES)[number];

export type MotherAdvisoryCode =
  | 'MOTHER_PATHOGEN_UNTESTED'
  | 'MOTHER_PATHOGEN_PENDING_LAB';

export interface MotherPropagationCandidate {
  readonly lotId: string;
  readonly organizationId: string;
  readonly lotStage: CannabisLotStage;
  readonly pathogenStatus: MotherPathogenStatus;
  readonly complianceHold: boolean;
  readonly lastPathogenTestedAt?: Date | string | null;
}

export interface MotherPropagationEligibilityResult {
  readonly allowed: boolean;
  readonly lotId: string;
  readonly organizationId: string;
  readonly pathogenStatus: MotherPathogenStatus;
  readonly blockingCodes: readonly DomainRuleErrorCode[];
  readonly advisoryCodes: readonly MotherAdvisoryCode[];
  readonly warnings: readonly string[];
  readonly boundaryKind: ComplianceBoundaryKind;
}

export const STATUTORY_MICRO_CULTIVATION_MAX_CANOPY_SQM = 800;
export const SQM_TO_SQCM = 10_000;
export const STATUTORY_MICRO_CULTIVATION_MAX_CANOPY_SQCM =
  STATUTORY_MICRO_CULTIVATION_MAX_CANOPY_SQM * SQM_TO_SQCM;

export interface CanopyTierInput {
  readonly tierId: string;
  readonly organizationId?: string;
  readonly roomCode?: string | null;
  readonly areaPerTierSqCm?: number;
  readonly lengthCm?: number;
  readonly widthCm?: number;
  readonly stackedTierCount?: number;
  readonly isActive?: boolean;
}

export interface CanopyUtilizationInput {
  readonly organizationId: string;
  readonly tiers: readonly CanopyTierInput[];
}

export interface CanopyEvaluationOptions {
  readonly maxCanopySqCm?: number;
}

export interface CanopyTierBreakdown {
  readonly tierId: string;
  readonly roomCode: string | null;
  readonly isActive: boolean;
  readonly stackedTierCount: number;
  readonly areaPerTierSqCm: number;
  readonly totalTierAreaSqCm: number;
  readonly totalTierAreaSqm: number;
}

export interface CanopyUtilizationResult {
  readonly organizationId: string;
  readonly totalActiveAreaSqCm: number;
  readonly totalActiveAreaSqm: number;
  readonly totalActiveAreaSqmFormatted: string;
  readonly maxCanopySqCm: number;
  readonly maxCanopySqm: number;
  readonly remainingAreaSqCm: number;
  readonly remainingAreaSqm: number;
  readonly excessAreaSqCm: number;
  readonly excessAreaSqm: number;
  readonly utilizationBps: number;
  readonly utilizationPct: number;
  readonly exceedsLimit: boolean;
  readonly allowed: boolean;
  readonly blockingCodes: readonly DomainRuleErrorCode[];
  readonly boundaryKind: ComplianceBoundaryKind;
  readonly tierBreakdown: readonly CanopyTierBreakdown[];
}

function isMotherPathogenStatus(value: unknown): value is MotherPathogenStatus {
  return (
    typeof value === 'string' &&
    (MOTHER_PATHOGEN_STATUSES as readonly string[]).includes(value)
  );
}

/**
 * Evaluates whether a mother plant lot is eligible for clone propagation.
 *
 * Hard-blocks `QUARANTINED_POSITIVE` (HLVd/pathogen positive), active
 * `complianceHold`, and non-`MOTHER_PLANT` stages while emitting non-blocking
 * advisories for `UNTESTED` and `PENDING_LAB` mothers.
 */
export function evaluateMotherPropagationEligibility(
  mother: MotherPropagationCandidate,
): MotherPropagationEligibilityResult {
  const lotId = assertNonEmptyTrimmedString(
    mother.lotId,
    'INVALID_INPUT',
    'mother.lotId is required.',
  );
  const organizationId = assertNonEmptyTrimmedString(
    mother.organizationId,
    'INVALID_INPUT',
    'mother.organizationId is required.',
  );

  if (!isMotherPathogenStatus(mother.pathogenStatus)) {
    throw new DomainRuleError(
      'INVALID_INPUT',
      `Invalid mother.pathogenStatus "${String(mother.pathogenStatus)}".`,
      { lotId, pathogenStatus: mother.pathogenStatus },
    );
  }

  const blockingCodes: DomainRuleErrorCode[] = [];
  const advisoryCodes: MotherAdvisoryCode[] = [];
  const warnings: string[] = [];

  if (mother.lotStage !== 'MOTHER_PLANT') {
    blockingCodes.push('INVALID_MOTHER_LOT_STAGE');
  }

  if (mother.pathogenStatus === 'QUARANTINED_POSITIVE') {
    blockingCodes.push('MOTHER_PATHOGEN_QUARANTINED');
  } else if (mother.pathogenStatus === 'UNTESTED') {
    advisoryCodes.push('MOTHER_PATHOGEN_UNTESTED');
    warnings.push(
      `Mother lot "${lotId}" has pathogenStatus UNTESTED; schedule HLVd/pathogen screening.`,
    );
  } else if (mother.pathogenStatus === 'PENDING_LAB') {
    advisoryCodes.push('MOTHER_PATHOGEN_PENDING_LAB');
    warnings.push(
      `Mother lot "${lotId}" has pathogenStatus PENDING_LAB; lab results are still pending.`,
    );
  }

  if (mother.complianceHold === true) {
    blockingCodes.push('LOT_COMPLIANCE_HOLD_ACTIVE');
  }

  return {
    allowed: blockingCodes.length === 0,
    lotId,
    organizationId,
    pathogenStatus: mother.pathogenStatus,
    blockingCodes,
    advisoryCodes,
    warnings,
    boundaryKind: 'INTERNAL_QAP_POLICY',
  };
}

/**
 * Asserts that a mother plant lot may be propagated into clones.
 * Throws `422 MOTHER_PATHOGEN_QUARANTINED` when `pathogenStatus === 'QUARANTINED_POSITIVE'`.
 */
export function assertMotherEligibleForPropagation(
  mother: MotherPropagationCandidate,
): MotherPropagationEligibilityResult {
  const result = evaluateMotherPropagationEligibility(mother);
  if (!result.allowed) {
    if (result.blockingCodes.includes('MOTHER_PATHOGEN_QUARANTINED')) {
      throw new DomainRuleError(
        'MOTHER_PATHOGEN_QUARANTINED',
        `Mother lot "${result.lotId}" is QUARANTINED_POSITIVE for HLVd/pathogen and cannot be propagated.`,
        {
          lotId: result.lotId,
          organizationId: result.organizationId,
          pathogenStatus: result.pathogenStatus,
          blockingCodes: result.blockingCodes,
        },
      );
    }
    const primaryCode = result.blockingCodes[0] ?? 'INVALID_INPUT';
    throw new DomainRuleError(
      primaryCode,
      `Mother lot "${result.lotId}" is blocked from propagation (${result.blockingCodes.join(', ')}).`,
      {
        lotId: result.lotId,
        organizationId: result.organizationId,
        blockingCodes: result.blockingCodes,
      },
    );
  }
  return result;
}

function assertNonNegativeCanopyInt(value: number, fieldName: string): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    !Number.isSafeInteger(value) ||
    value < 0
  ) {
    throw new DomainRuleError(
      'INVALID_CANOPY_AREA',
      `${fieldName} must be a non-negative safe integer.`,
      { fieldName, value },
    );
  }
  return value;
}

function assertPositiveCanopyInt(value: number, fieldName: string): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    !Number.isSafeInteger(value) ||
    value <= 0
  ) {
    throw new DomainRuleError(
      'INVALID_CANOPY_AREA',
      `${fieldName} must be a positive safe integer.`,
      { fieldName, value },
    );
  }
  return value;
}

/**
 * Formats an integer area in square centimeters (`cm²`) as an exact 4-decimal `m²` string.
 */
export function formatSqCmAsSqm(sqCm: number): string {
  const checked = assertNonNegativeCanopyInt(sqCm, 'sqCm');
  const raw = BigInt(checked);
  const whole = raw / BigInt(SQM_TO_SQCM);
  const frac = raw % BigInt(SQM_TO_SQCM);
  return `${whole.toString()}.${frac.toString().padStart(4, '0')}`;
}

function resolveTierAreaSqCmBigInt(
  tier: CanopyTierInput,
  tierId: string,
): bigint {
  const hasArea = tier.areaPerTierSqCm !== undefined;
  const hasLength = tier.lengthCm !== undefined;
  const hasWidth = tier.widthCm !== undefined;

  if (!hasArea && !hasLength && !hasWidth) {
    throw new DomainRuleError(
      'INVALID_CANOPY_AREA',
      `Canopy tier "${tierId}" must specify areaPerTierSqCm or both lengthCm and widthCm.`,
      { tierId },
    );
  }

  if (hasLength !== hasWidth) {
    throw new DomainRuleError(
      'INVALID_CANOPY_AREA',
      `Canopy tier "${tierId}" must specify both lengthCm and widthCm together.`,
      { tierId, hasLength, hasWidth },
    );
  }

  let areaBigInt: bigint | null = null;
  if (hasArea) {
    areaBigInt = BigInt(
      assertNonNegativeCanopyInt(
        tier.areaPerTierSqCm!,
        `tiers[${tierId}].areaPerTierSqCm`,
      ),
    );
  }

  let rectBigInt: bigint | null = null;
  if (hasLength && hasWidth) {
    const length = BigInt(
      assertNonNegativeCanopyInt(tier.lengthCm!, `tiers[${tierId}].lengthCm`),
    );
    const width = BigInt(
      assertNonNegativeCanopyInt(tier.widthCm!, `tiers[${tierId}].widthCm`),
    );
    rectBigInt = length * width;
  }

  if (areaBigInt !== null && rectBigInt !== null && areaBigInt !== rectBigInt) {
    throw new DomainRuleError(
      'INVALID_CANOPY_AREA',
      `Canopy tier "${tierId}" has conflicting areaPerTierSqCm (${areaBigInt.toString()}) vs lengthCm * widthCm (${rectBigInt.toString()}).`,
      {
        tierId,
        areaPerTierSqCm: areaBigInt.toString(),
        computedRectAreaSqCm: rectBigInt.toString(),
      },
    );
  }

  const resolved = areaBigInt ?? rectBigInt!;
  if (resolved > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new DomainRuleError(
      'INVALID_CANOPY_AREA',
      `Canopy tier "${tierId}" area exceeds safe integer bounds.`,
      { tierId, areaSqCm: resolved.toString() },
    );
  }
  return resolved;
}

/**
 * Evaluates active stacked vertical canopy surface area against the statutory
 * `800 m²` (`8,000,000 cm²`) micro-cultivation ceiling under `SOR/2025-43` s. 13(1)(a).
 *
 * Tenant options may tighten `maxCanopySqCm` below `8,000,000 cm²`, but any
 * cap `<= 0` or `> 8,000,000 cm²` fails closed with `INVALID_CANOPY_AREA`.
 */
export function evaluateCanopyUtilization(
  input: CanopyUtilizationInput,
  options?: CanopyEvaluationOptions,
): CanopyUtilizationResult {
  const organizationId = assertNonEmptyTrimmedString(
    input.organizationId,
    'INVALID_INPUT',
    'organizationId is required.',
  );

  const maxCanopySqCm =
    options?.maxCanopySqCm !== undefined
      ? assertPositiveCanopyInt(options.maxCanopySqCm, 'options.maxCanopySqCm')
      : STATUTORY_MICRO_CULTIVATION_MAX_CANOPY_SQCM;

  if (maxCanopySqCm > STATUTORY_MICRO_CULTIVATION_MAX_CANOPY_SQCM) {
    throw new DomainRuleError(
      'INVALID_CANOPY_AREA',
      `options.maxCanopySqCm (${maxCanopySqCm}) cannot exceed statutory 800 m² ceiling (${STATUTORY_MICRO_CULTIVATION_MAX_CANOPY_SQCM} cm²).`,
      {
        maxCanopySqCm,
        statutoryMaxCanopySqCm: STATUTORY_MICRO_CULTIVATION_MAX_CANOPY_SQCM,
      },
    );
  }

  const seenTierIds = new Set<string>();
  const tierBreakdown: CanopyTierBreakdown[] = [];
  let totalActiveBigInt = 0n;

  for (let i = 0; i < input.tiers.length; i += 1) {
    const tier = input.tiers[i]!;
    const tierId = assertNonEmptyTrimmedString(
      tier.tierId,
      'INVALID_INPUT',
      `tiers[${i}].tierId is required.`,
    );

    if (seenTierIds.has(tierId)) {
      throw new DomainRuleError(
        'DUPLICATE_ENTITY_ID',
        `Duplicate canopy tierId "${tierId}".`,
        { tierId },
      );
    }
    seenTierIds.add(tierId);

    if (tier.organizationId !== undefined && tier.organizationId !== organizationId) {
      throw new DomainRuleError(
        'ORGANIZATION_MISMATCH',
        `Canopy tier "${tierId}" belongs to "${tier.organizationId}", expected "${organizationId}".`,
        { tierId, tierOrganizationId: tier.organizationId, organizationId },
      );
    }

    const stackedTierCount =
      tier.stackedTierCount !== undefined
        ? assertPositiveCanopyInt(
            tier.stackedTierCount,
            `tiers[${tierId}].stackedTierCount`,
          )
        : 1;

    const areaPerTierBigInt = resolveTierAreaSqCmBigInt(tier, tierId);
    const totalTierBigInt = areaPerTierBigInt * BigInt(stackedTierCount);
    if (totalTierBigInt > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new DomainRuleError(
        'INVALID_CANOPY_AREA',
        `Canopy tier "${tierId}" total stacked area exceeds safe integer bounds.`,
        { tierId, totalTierAreaSqCm: totalTierBigInt.toString() },
      );
    }

    const isActive = tier.isActive !== false;
    if (isActive) {
      totalActiveBigInt += totalTierBigInt;
    }

    const areaPerTierSqCm = Number(areaPerTierBigInt);
    const totalTierAreaSqCm = Number(totalTierBigInt);

    tierBreakdown.push({
      tierId,
      roomCode: isNonEmptyTrimmedString(tier.roomCode)
        ? tier.roomCode.trim()
        : null,
      isActive,
      stackedTierCount,
      areaPerTierSqCm,
      totalTierAreaSqCm,
      totalTierAreaSqm: totalTierAreaSqCm / SQM_TO_SQCM,
    });
  }

  const totalActiveAreaSqCm = bigIntToSafeNumber(
    totalActiveBigInt,
    'totalActiveAreaSqCm',
  );
  const maxBigInt = BigInt(maxCanopySqCm);
  const exceedsLimit = totalActiveBigInt > maxBigInt;
  const remainingAreaSqCm = exceedsLimit
    ? 0
    : bigIntToSafeNumber(maxBigInt - totalActiveBigInt, 'remainingAreaSqCm');
  const excessAreaSqCm = exceedsLimit
    ? bigIntToSafeNumber(totalActiveBigInt - maxBigInt, 'excessAreaSqCm')
    : 0;

  const utilizationBps = bigIntToSafeNumber(
    divideBigIntHalfUp(totalActiveBigInt * 10_000n, maxBigInt),
    'utilizationBps',
  );

  const blockingCodes: DomainRuleErrorCode[] = exceedsLimit
    ? ['CANOPY_LIMIT_EXCEEDED']
    : [];

  return {
    organizationId,
    totalActiveAreaSqCm,
    totalActiveAreaSqm: totalActiveAreaSqCm / SQM_TO_SQCM,
    totalActiveAreaSqmFormatted: formatSqCmAsSqm(totalActiveAreaSqCm),
    maxCanopySqCm,
    maxCanopySqm: maxCanopySqCm / SQM_TO_SQCM,
    remainingAreaSqCm,
    remainingAreaSqm: remainingAreaSqCm / SQM_TO_SQCM,
    excessAreaSqCm,
    excessAreaSqm: excessAreaSqCm / SQM_TO_SQCM,
    utilizationBps,
    utilizationPct: utilizationBps / 100,
    exceedsLimit,
    allowed: !exceedsLimit,
    blockingCodes,
    boundaryKind: 'STATUTORY_HEALTH_CANADA_SOR_2025_43',
    tierBreakdown,
  };
}

/**
 * Asserts that total active stacked canopy area is within the `800 m²` (`8,000,000 cm²`)
 * micro-cultivation limit (`SOR/2025-43` s. 13(1)(a)).
 */
export function assertCanopyWithinMicroLimit(
  input: CanopyUtilizationInput,
  options?: CanopyEvaluationOptions,
): CanopyUtilizationResult {
  const result = evaluateCanopyUtilization(input, options);
  if (result.exceedsLimit) {
    throw new DomainRuleError(
      'CANOPY_LIMIT_EXCEEDED',
      `Active stacked canopy area ${result.totalActiveAreaSqmFormatted} m² (${result.totalActiveAreaSqCm} cm²) exceeds limit ${result.maxCanopySqm} m² (${result.maxCanopySqCm} cm²).`,
      {
        organizationId: result.organizationId,
        totalActiveAreaSqCm: result.totalActiveAreaSqCm,
        maxCanopySqCm: result.maxCanopySqCm,
        excessAreaSqCm: result.excessAreaSqCm,
      },
    );
  }
  return result;
}
