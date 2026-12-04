import type {
  CannabisProductionRunStatus,
  CannabisRunType,
  UserRole,
} from '@prisma/client';
import type { PricingAndCompliancePolicy } from '../../ports';
import {
  type ComplianceBoundaryKind,
  type DomainRuleErrorCode,
  DomainRuleError,
  absBigInt,
  assertBigInt,
  assertNonEmptyTrimmedString,
  assertNonNegativeBigInt,
  assertPositiveBigInt,
  bigIntToSafeNumber,
  divideBigIntHalfUp,
  isNonEmptyTrimmedString,
  parseDecimalToRational,
} from '../domain-primitives';

export type { ComplianceBoundaryKind };

export const DEFAULT_QAP_VARIANCE_THRESHOLD_BPS = 200;
export const DEFAULT_CURING_MOISTURE_LOSS_MIN_BPS = 7200;
export const DEFAULT_CURING_MOISTURE_LOSS_MAX_BPS = 8000;
export const QAP_SIGNOFF_MIN_REASON_LENGTH = 10;
export const VOID_REASON_MIN_LENGTH = 5;

export const STATUTORY_MICRO_PROCESSING_ANNUAL_CAP_KG = 2400;
export const TENTH_GRAMS_PER_KG = 10_000n;
export const STATUTORY_MICRO_PROCESSING_ANNUAL_CAP_TENTH_GRAMS =
  BigInt(STATUTORY_MICRO_PROCESSING_ANNUAL_CAP_KG) * TENTH_GRAMS_PER_KG;

const STATUTORY_MAX_CANOPY_SQCM = 8_000_000;
const STATUTORY_EXTRACT_NON_DISCRETE_MAX_THC_MG = 1_000n;

const QAP_AUTHORIZED_ROLES: ReadonlySet<UserRole> = new Set<UserRole>([
  'CANNABIS_QAP_COMPLIANCE',
  'ARCHITECT_CFO',
]);

export type CannabisCompliancePolicySlice = Pick<
  PricingAndCompliancePolicy,
  'cannabisCompliance'
>;

export interface ExtractedCannabisPolicyThresholds {
  readonly qapVarianceThresholdBps: number;
  readonly curingMoistureLossMinBps: number;
  readonly curingMoistureLossMaxBps: number;
  readonly maxCanopySqCm: number;
  readonly annualMicroProcessingCapTenthGrams: bigint;
  readonly extractNonDiscreteContainerMaxThcMg: bigint;
  readonly requireSecondWitnessForExciseStampedDestruction: boolean;
}

function fractionRateToBps(rate: number, fieldName: string): number {
  const rational = parseDecimalToRational(rate, fieldName);
  const bps = bigIntToSafeNumber(
    divideBigIntHalfUp(rational.num * 10_000n, rational.den),
    fieldName,
  );
  if (bps < 0 || bps > 10_000) {
    throw new DomainRuleError(
      'INVALID_BASIS_POINTS',
      `${fieldName} must convert to basis points between 0 and 10000.`,
      { fieldName, rate, bps },
    );
  }
  return bps;
}

/**
 * Pure structural adapter converting `CannabisCompliancePolicySlice` decimal
 * policy values into integer basis points, `cm²`, tenth-grams, and mg THC.
 * Rejects policy values that would relax statutory ceilings.
 */
export function extractCannabisPolicyThresholds(
  policy: CannabisCompliancePolicySlice,
): ExtractedCannabisPolicyThresholds {
  const cc = policy.cannabisCompliance;

  const qapVarianceThresholdBps = fractionRateToBps(
    cc.maxUnaccountedVarianceAlertPct,
    'cannabisCompliance.maxUnaccountedVarianceAlertPct',
  );
  const curingMoistureLossMinBps = fractionRateToBps(
    cc.wetToDryMoistureLossMinPct,
    'cannabisCompliance.wetToDryMoistureLossMinPct',
  );
  const curingMoistureLossMaxBps = fractionRateToBps(
    cc.wetToDryMoistureLossMaxPct,
    'cannabisCompliance.wetToDryMoistureLossMaxPct',
  );
  if (curingMoistureLossMinBps > curingMoistureLossMaxBps) {
    throw new DomainRuleError(
      'INVALID_BASIS_POINTS',
      'wetToDryMoistureLossMinPct cannot exceed wetToDryMoistureLossMaxPct.',
      { curingMoistureLossMinBps, curingMoistureLossMaxBps },
    );
  }

  const canopyRational = parseDecimalToRational(
    cc.microCultivationMaxCanopySqm,
    'cannabisCompliance.microCultivationMaxCanopySqm',
  );
  const maxCanopySqCm = bigIntToSafeNumber(
    divideBigIntHalfUp(canopyRational.num * 10_000n, canopyRational.den),
    'cannabisCompliance.microCultivationMaxCanopySqm',
  );
  if (maxCanopySqCm <= 0 || maxCanopySqCm > STATUTORY_MAX_CANOPY_SQCM) {
    throw new DomainRuleError(
      'INVALID_CANOPY_AREA',
      `Configured microCultivationMaxCanopySqm (${maxCanopySqCm} cm²) must be between 1 and ${STATUTORY_MAX_CANOPY_SQCM} cm².`,
      { maxCanopySqCm, statutoryMaxCanopySqCm: STATUTORY_MAX_CANOPY_SQCM },
    );
  }

  const capRational = parseDecimalToRational(
    cc.microProcessingAnnualDriedEquivMaxKg,
    'cannabisCompliance.microProcessingAnnualDriedEquivMaxKg',
  );
  const annualMicroProcessingCapTenthGrams = divideBigIntHalfUp(
    capRational.num * TENTH_GRAMS_PER_KG,
    capRational.den,
  );
  if (
    annualMicroProcessingCapTenthGrams <= 0n ||
    annualMicroProcessingCapTenthGrams >
      STATUTORY_MICRO_PROCESSING_ANNUAL_CAP_TENTH_GRAMS
  ) {
    throw new DomainRuleError(
      'INVALID_BIGINT_MASS',
      `Configured microProcessingAnnualDriedEquivMaxKg must be within statutory 2,400 kg cap.`,
      {
        annualMicroProcessingCapTenthGrams:
          annualMicroProcessingCapTenthGrams.toString(),
        statutoryCapTenthGrams:
          STATUTORY_MICRO_PROCESSING_ANNUAL_CAP_TENTH_GRAMS.toString(),
      },
    );
  }

  if (
    typeof cc.extractNonDiscreteContainerMaxThcMg !== 'number' ||
    !Number.isSafeInteger(cc.extractNonDiscreteContainerMaxThcMg) ||
    cc.extractNonDiscreteContainerMaxThcMg <= 0 ||
    BigInt(cc.extractNonDiscreteContainerMaxThcMg) >
      STATUTORY_EXTRACT_NON_DISCRETE_MAX_THC_MG
  ) {
    throw new DomainRuleError(
      'EXTRACT_THC_CONTAINER_CAP_EXCEEDED',
      `Configured extractNonDiscreteContainerMaxThcMg must be between 1 and ${STATUTORY_EXTRACT_NON_DISCRETE_MAX_THC_MG.toString()} mg.`,
      {
        extractNonDiscreteContainerMaxThcMg:
          cc.extractNonDiscreteContainerMaxThcMg,
      },
    );
  }

  return {
    qapVarianceThresholdBps,
    curingMoistureLossMinBps,
    curingMoistureLossMaxBps,
    maxCanopySqCm,
    annualMicroProcessingCapTenthGrams,
    extractNonDiscreteContainerMaxThcMg: BigInt(
      cc.extractNonDiscreteContainerMaxThcMg,
    ),
    requireSecondWitnessForExciseStampedDestruction:
      cc.requireSecondWitnessForExciseStampedDestruction === true,
  };
}

/**
 * Asserts that a `ProductionRun` status is still mutable (`DRAFT` or `IN_PROGRESS`).
 * Rejects `FINALIZED` and `VOIDED` runs with `422 PRODUCTION_RUN_IMMUTABLE`.
 */
export function assertProductionRunMutable(
  status: CannabisProductionRunStatus,
): void {
  if (status === 'DRAFT' || status === 'IN_PROGRESS') {
    return;
  }
  if (status === 'FINALIZED' || status === 'VOIDED') {
    throw new DomainRuleError(
      'PRODUCTION_RUN_IMMUTABLE',
      `Production run in terminal status "${status}" is strictly immutable.`,
      { status },
    );
  }
  throw new DomainRuleError(
    'INVALID_PRODUCTION_RUN_TRANSITION',
    `Unexpected ProductionRun status "${String(status)}". Expected DRAFT or IN_PROGRESS.`,
    { status },
  );
}

export interface ProductionRunTransitionFacts {
  readonly voidReason?: string | null;
}

export interface ProductionRunTransitionResult {
  readonly fromStatus: CannabisProductionRunStatus;
  readonly toStatus: CannabisProductionRunStatus;
  readonly voidReason: string | null;
}

/**
 * Enforces the `ProductionRun` lifecycle DAG:
 * `DRAFT -> IN_PROGRESS`, `IN_PROGRESS -> FINALIZED`, and `DRAFT | IN_PROGRESS -> VOIDED`.
 * Rejects backward transitions, `DRAFT -> FINALIZED`, and mutations on terminal states.
 */
export function validateProductionRunTransition(
  fromStatus: CannabisProductionRunStatus,
  toStatus: CannabisProductionRunStatus,
  facts?: ProductionRunTransitionFacts,
): ProductionRunTransitionResult {
  assertProductionRunMutable(fromStatus);

  if (toStatus === 'VOIDED') {
    const trimmedReason = isNonEmptyTrimmedString(facts?.voidReason)
      ? facts!.voidReason.trim()
      : '';
    if (trimmedReason.length < VOID_REASON_MIN_LENGTH) {
      throw new DomainRuleError(
        'PRODUCTION_RUN_VOID_REASON_REQUIRED',
        `Transitioning a ProductionRun to VOIDED requires a voidReason of at least ${VOID_REASON_MIN_LENGTH} characters.`,
        { fromStatus, toStatus, reasonLength: trimmedReason.length },
      );
    }
    return {
      fromStatus,
      toStatus,
      voidReason: trimmedReason,
    };
  }

  if (fromStatus === 'DRAFT' && toStatus === 'IN_PROGRESS') {
    return { fromStatus, toStatus, voidReason: null };
  }

  if (fromStatus === 'IN_PROGRESS' && toStatus === 'FINALIZED') {
    return { fromStatus, toStatus, voidReason: null };
  }

  throw new DomainRuleError(
    'INVALID_PRODUCTION_RUN_TRANSITION',
    `Invalid ProductionRun status transition "${fromStatus}" -> "${toStatus}".`,
    { fromStatus, toStatus },
  );
}

export interface ProductionRunInputLine {
  readonly sourceLotId: string;
  readonly organizationId?: string;
  readonly consumedMassTenthGrams: bigint;
  readonly availableLotMassTenthGrams?: bigint | null;
  readonly consumedDiscreteUnits?: number;
}

export interface ProductionRunOutputLine {
  readonly outputLotId: string;
  readonly organizationId?: string;
  readonly yieldedMassTenthGrams: bigint;
  readonly yieldedDiscreteUnits?: number;
  readonly complianceHold: boolean;
}

export interface QapSignOffInput {
  readonly verifiedByQapUserId: string;
  readonly verifierRole: UserRole;
  readonly organizationId?: string;
  readonly isActiveMember: boolean;
  readonly qapVarianceReasonNote: string;
}

export interface ProductionRunFinalizationInput {
  readonly productionRunId: string;
  readonly organizationId: string;
  readonly runType: CannabisRunType;
  readonly currentStatus: CannabisProductionRunStatus;
  readonly inputs: readonly ProductionRunInputLine[];
  readonly outputs: readonly ProductionRunOutputLine[];
  readonly processLossMassTenthGrams: bigint;
  readonly destroyedByproductMassTenthGrams: bigint;
  readonly unaccountedVarianceTenthGrams: bigint;
  readonly declaredTotalInputMassTenthGrams?: bigint | null;
  readonly declaredTotalOutputMassTenthGrams?: bigint | null;
  readonly declaredRequiresQapVarianceReview?: boolean | null;
  readonly qapSignOff?: QapSignOffInput | null;
}

export interface ProductionRunEvaluationOptions {
  readonly qapVarianceThresholdBps?: number;
  readonly curingMoistureLossMinBps?: number;
  readonly curingMoistureLossMaxBps?: number;
}

export interface ProductionRunFinalizationResult {
  readonly allowed: boolean;
  readonly productionRunId: string;
  readonly organizationId: string;
  readonly runType: CannabisRunType;
  readonly totalInputMassTenthGrams: bigint;
  readonly totalOutputMassTenthGrams: bigint;
  readonly processLossMassTenthGrams: bigint;
  readonly destroyedByproductMassTenthGrams: bigint;
  readonly unaccountedVarianceTenthGrams: bigint;
  readonly absUnaccountedVarianceTenthGrams: bigint;
  readonly variancePercentageThousandths: number;
  readonly variancePct: number;
  readonly variancePctString: string;
  readonly qapVarianceThresholdBps: number;
  readonly exceedsQapVarianceThreshold: boolean;
  readonly moistureLossBps: number | null;
  readonly moistureLossOutOfBand: boolean;
  readonly requiresQapVarianceReview: boolean;
  readonly allOutputsOnComplianceHold: boolean;
  readonly qapSignOffValid: boolean;
  readonly verifiedByQapUserId: string | null;
  readonly qapVarianceReasonNote: string | null;
  readonly boundaryKind: ComplianceBoundaryKind;
  readonly isStatutoryAllowance: false;
  readonly blockingCodes: readonly DomainRuleErrorCode[];
  readonly warnings: readonly string[];
}

function assertValidBps(value: number, fieldName: string): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > 10_000
  ) {
    throw new DomainRuleError(
      'INVALID_BASIS_POINTS',
      `${fieldName} must be an integer basis-point value between 0 and 10000.`,
      { fieldName, value },
    );
  }
  return value;
}

function formatThousandthsPct(thousandths: bigint): string {
  const sign = thousandths < 0n ? '-' : '';
  const abs = thousandths < 0n ? -thousandths : thousandths;
  const whole = abs / 1000n;
  const frac = abs % 1000n;
  return `${sign}${whole.toString()}.${frac.toString().padStart(3, '0')}`;
}

/**
 * Evaluates M:N `ProductionRun` finalization under `RULE-CAN-001` in exact `BigInt`
 * tenth-grams (`0.1 g` = `0.0001 kg`).
 *
 * Explicitly models `qapVarianceThresholdBps` (default `200` bps = `2.0%`) and the
 * `DRYING_CURING` moisture loss band as an `INTERNAL_QAP_POLICY` hold gate
 * (`isStatutoryAllowance: false`) — never a statutory Health Canada or CRA allowance.
 */
export function evaluateProductionRunFinalization(
  input: ProductionRunFinalizationInput,
  options?: ProductionRunEvaluationOptions,
): ProductionRunFinalizationResult {
  const productionRunId = assertNonEmptyTrimmedString(
    input.productionRunId,
    'INVALID_INPUT',
    'productionRunId is required.',
  );
  const organizationId = assertNonEmptyTrimmedString(
    input.organizationId,
    'INVALID_INPUT',
    'organizationId is required.',
  );

  assertProductionRunMutable(input.currentStatus);
  if (input.currentStatus !== 'IN_PROGRESS') {
    throw new DomainRuleError(
      'INVALID_PRODUCTION_RUN_TRANSITION',
      `ProductionRun "${productionRunId}" must be IN_PROGRESS before finalization (got "${input.currentStatus}").`,
      { productionRunId, currentStatus: input.currentStatus },
    );
  }

  const qapVarianceThresholdBps =
    options?.qapVarianceThresholdBps !== undefined
      ? assertValidBps(
          options.qapVarianceThresholdBps,
          'options.qapVarianceThresholdBps',
        )
      : DEFAULT_QAP_VARIANCE_THRESHOLD_BPS;

  const curingMoistureLossMinBps =
    options?.curingMoistureLossMinBps !== undefined
      ? assertValidBps(
          options.curingMoistureLossMinBps,
          'options.curingMoistureLossMinBps',
        )
      : DEFAULT_CURING_MOISTURE_LOSS_MIN_BPS;

  const curingMoistureLossMaxBps =
    options?.curingMoistureLossMaxBps !== undefined
      ? assertValidBps(
          options.curingMoistureLossMaxBps,
          'options.curingMoistureLossMaxBps',
        )
      : DEFAULT_CURING_MOISTURE_LOSS_MAX_BPS;

  if (curingMoistureLossMinBps > curingMoistureLossMaxBps) {
    throw new DomainRuleError(
      'INVALID_BASIS_POINTS',
      'curingMoistureLossMinBps cannot exceed curingMoistureLossMaxBps.',
      { curingMoistureLossMinBps, curingMoistureLossMaxBps },
    );
  }

  if (input.inputs.length === 0) {
    throw new DomainRuleError(
      'PRODUCTION_RUN_INPUTS_REQUIRED',
      `ProductionRun "${productionRunId}" requires at least 1 input lot row.`,
      { productionRunId },
    );
  }

  if (input.outputs.length === 0) {
    throw new DomainRuleError(
      'PRODUCTION_RUN_OUTPUTS_REQUIRED',
      `ProductionRun "${productionRunId}" requires at least 1 output lot row.`,
      { productionRunId },
    );
  }

  const seenSourceLots = new Set<string>();
  let totalInput = 0n;

  for (let i = 0; i < input.inputs.length; i += 1) {
    const line = input.inputs[i]!;
    const sourceLotId = assertNonEmptyTrimmedString(
      line.sourceLotId,
      'INVALID_INPUT',
      `inputs[${i}].sourceLotId is required.`,
    );
    if (seenSourceLots.has(sourceLotId)) {
      throw new DomainRuleError(
        'PRODUCTION_RUN_DUPLICATE_LOT',
        `Duplicate sourceLotId "${sourceLotId}" in ProductionRun "${productionRunId}".`,
        { productionRunId, sourceLotId },
      );
    }
    seenSourceLots.add(sourceLotId);

    if (line.organizationId !== undefined && line.organizationId !== organizationId) {
      throw new DomainRuleError(
        'ORGANIZATION_MISMATCH',
        `Input lot "${sourceLotId}" belongs to "${line.organizationId}", expected "${organizationId}".`,
        { productionRunId, sourceLotId },
      );
    }

    const consumed = assertPositiveBigInt(
      line.consumedMassTenthGrams,
      `inputs[${sourceLotId}].consumedMassTenthGrams`,
    );

    if (
      line.availableLotMassTenthGrams !== undefined &&
      line.availableLotMassTenthGrams !== null
    ) {
      const available = assertNonNegativeBigInt(
        line.availableLotMassTenthGrams,
        `inputs[${sourceLotId}].availableLotMassTenthGrams`,
      );
      if (consumed > available) {
        throw new DomainRuleError(
          'INSUFFICIENT_LOT_MASS',
          `Input lot "${sourceLotId}" has ${available.toString()} tenth-grams available, cannot consume ${consumed.toString()}.`,
          {
            productionRunId,
            sourceLotId,
            availableMassTenthGrams: available.toString(),
            consumedMassTenthGrams: consumed.toString(),
          },
        );
      }
    }

    totalInput += consumed;
  }

  const seenOutputLots = new Set<string>();
  let totalOutput = 0n;
  let allOutputsOnComplianceHold = true;

  for (let i = 0; i < input.outputs.length; i += 1) {
    const line = input.outputs[i]!;
    const outputLotId = assertNonEmptyTrimmedString(
      line.outputLotId,
      'INVALID_INPUT',
      `outputs[${i}].outputLotId is required.`,
    );
    if (seenOutputLots.has(outputLotId) || seenSourceLots.has(outputLotId)) {
      throw new DomainRuleError(
        'PRODUCTION_RUN_DUPLICATE_LOT',
        `Duplicate or input-colliding outputLotId "${outputLotId}" in ProductionRun "${productionRunId}".`,
        { productionRunId, outputLotId },
      );
    }
    seenOutputLots.add(outputLotId);

    if (line.organizationId !== undefined && line.organizationId !== organizationId) {
      throw new DomainRuleError(
        'ORGANIZATION_MISMATCH',
        `Output lot "${outputLotId}" belongs to "${line.organizationId}", expected "${organizationId}".`,
        { productionRunId, outputLotId },
      );
    }

    const yielded = assertNonNegativeBigInt(
      line.yieldedMassTenthGrams,
      `outputs[${outputLotId}].yieldedMassTenthGrams`,
    );
    const discreteUnits = line.yieldedDiscreteUnits ?? 0;
    if (!Number.isSafeInteger(discreteUnits) || discreteUnits < 0) {
      throw new DomainRuleError(
        'INVALID_INPUT',
        `outputs[${outputLotId}].yieldedDiscreteUnits must be a non-negative safe integer.`,
        { outputLotId, yieldedDiscreteUnits: discreteUnits },
      );
    }
    if (yielded === 0n && discreteUnits <= 0) {
      throw new DomainRuleError(
        'PRODUCTION_RUN_OUTPUTS_REQUIRED',
        `Output lot "${outputLotId}" must yield either positive mass or positive discrete units.`,
        { productionRunId, outputLotId },
      );
    }

    if (line.complianceHold !== true) {
      allOutputsOnComplianceHold = false;
    }

    totalOutput += yielded;
  }

  if (
    input.declaredTotalInputMassTenthGrams !== undefined &&
    input.declaredTotalInputMassTenthGrams !== null
  ) {
    const declaredInput = assertPositiveBigInt(
      input.declaredTotalInputMassTenthGrams,
      'declaredTotalInputMassTenthGrams',
    );
    if (declaredInput !== totalInput) {
      throw new DomainRuleError(
        'PRODUCTION_RUN_TOTAL_MISMATCH',
        `Declared totalInputMassTenthGrams (${declaredInput.toString()}) disagrees with sum of inputs (${totalInput.toString()}).`,
        {
          productionRunId,
          declaredTotalInputMassTenthGrams: declaredInput.toString(),
          computedTotalInputMassTenthGrams: totalInput.toString(),
        },
      );
    }
  }

  if (
    input.declaredTotalOutputMassTenthGrams !== undefined &&
    input.declaredTotalOutputMassTenthGrams !== null
  ) {
    const declaredOutput = assertNonNegativeBigInt(
      input.declaredTotalOutputMassTenthGrams,
      'declaredTotalOutputMassTenthGrams',
    );
    if (declaredOutput !== totalOutput) {
      throw new DomainRuleError(
        'PRODUCTION_RUN_TOTAL_MISMATCH',
        `Declared totalOutputMassTenthGrams (${declaredOutput.toString()}) disagrees with sum of outputs (${totalOutput.toString()}).`,
        {
          productionRunId,
          declaredTotalOutputMassTenthGrams: declaredOutput.toString(),
          computedTotalOutputMassTenthGrams: totalOutput.toString(),
        },
      );
    }
  }

  const processLoss = assertNonNegativeBigInt(
    input.processLossMassTenthGrams,
    'processLossMassTenthGrams',
  );
  const destroyedByproduct = assertNonNegativeBigInt(
    input.destroyedByproductMassTenthGrams,
    'destroyedByproductMassTenthGrams',
  );
  const unaccountedVariance = assertBigInt(
    input.unaccountedVarianceTenthGrams,
    'unaccountedVarianceTenthGrams',
  );

  const rhs = totalOutput + processLoss + destroyedByproduct + unaccountedVariance;
  if (totalInput !== rhs) {
    throw new DomainRuleError(
      'PRODUCTION_RUN_MASS_BALANCE_VIOLATED',
      `Mass-balance conservation violated on "${productionRunId}": totalInput (${totalInput.toString()}) != totalOutput + processLoss + destroyedByproduct + unaccountedVariance (${rhs.toString()}).`,
      {
        productionRunId,
        totalInputMassTenthGrams: totalInput.toString(),
        totalOutputMassTenthGrams: totalOutput.toString(),
        processLossMassTenthGrams: processLoss.toString(),
        destroyedByproductMassTenthGrams: destroyedByproduct.toString(),
        unaccountedVarianceTenthGrams: unaccountedVariance.toString(),
      },
    );
  }

  // Evaluate unrounded internal QAP policy threshold BEFORE rounding for display
  const absVariance = absBigInt(unaccountedVariance);
  const exceedsQapVarianceThreshold =
    absVariance * 10_000n > totalInput * BigInt(qapVarianceThresholdBps);

  let moistureLossBps: number | null = null;
  let moistureLossOutOfBand = false;
  if (input.runType === 'DRYING_CURING') {
    moistureLossBps = bigIntToSafeNumber(
      divideBigIntHalfUp(processLoss * 10_000n, totalInput),
      'moistureLossBps',
    );
    moistureLossOutOfBand =
      processLoss * 10_000n < totalInput * BigInt(curingMoistureLossMinBps) ||
      processLoss * 10_000n > totalInput * BigInt(curingMoistureLossMaxBps);
  }

  const varianceThousandthsBigInt = divideBigIntHalfUp(
    unaccountedVariance * 100_000n,
    totalInput,
  );
  const variancePercentageThousandths = bigIntToSafeNumber(
    varianceThousandthsBigInt,
    'variancePercentageThousandths',
  );
  const variancePctString = formatThousandthsPct(varianceThousandthsBigInt);

  const blockingCodes: DomainRuleErrorCode[] = [];
  const warnings: string[] = [];

  let qapSignOffValid = false;
  let verifiedByQapUserId: string | null = null;
  let qapVarianceReasonNote: string | null = null;

  if (input.qapSignOff) {
    const signOff = input.qapSignOff;
    const sameOrg =
      signOff.organizationId === undefined ||
      signOff.organizationId === organizationId;
    const roleAuthorized = QAP_AUTHORIZED_ROLES.has(signOff.verifierRole);
    const hasUserId = isNonEmptyTrimmedString(signOff.verifiedByQapUserId);
    const trimmedNote = isNonEmptyTrimmedString(signOff.qapVarianceReasonNote)
      ? signOff.qapVarianceReasonNote.trim()
      : '';

    if (!sameOrg || !roleAuthorized || signOff.isActiveMember !== true || !hasUserId) {
      blockingCodes.push('QAP_SIGNOFF_UNAUTHORIZED');
    } else if (trimmedNote.length < QAP_SIGNOFF_MIN_REASON_LENGTH) {
      blockingCodes.push('QAP_VARIANCE_REVIEW_REQUIRED');
    } else {
      qapSignOffValid = true;
      verifiedByQapUserId = signOff.verifiedByQapUserId.trim();
      qapVarianceReasonNote = trimmedNote;
    }
  }

  const requiresQapVarianceReview =
    exceedsQapVarianceThreshold || moistureLossOutOfBand;

  if (exceedsQapVarianceThreshold) {
    warnings.push(
      `Internal QAP variance policy triggered: |unaccountedVariance| (${variancePctString}%) exceeds configurable ${qapVarianceThresholdBps} bps threshold (internal QAP policy, not a statutory allowance).`,
    );
  }

  if (moistureLossOutOfBand) {
    warnings.push(
      `DRYING_CURING moisture loss (${moistureLossBps} bps) falls outside configured ${curingMoistureLossMinBps}-${curingMoistureLossMaxBps} bps band.`,
    );
  }

  if (requiresQapVarianceReview) {
    if (input.declaredRequiresQapVarianceReview === false) {
      if (!blockingCodes.includes('QAP_VARIANCE_REVIEW_REQUIRED')) {
        blockingCodes.push('QAP_VARIANCE_REVIEW_REQUIRED');
      }
    } else if (!allOutputsOnComplianceHold && !qapSignOffValid) {
      if (
        !blockingCodes.includes('QAP_SIGNOFF_UNAUTHORIZED') &&
        !blockingCodes.includes('QAP_VARIANCE_REVIEW_REQUIRED')
      ) {
        blockingCodes.push('QAP_VARIANCE_REVIEW_REQUIRED');
      }
    }
  }

  return {
    allowed: blockingCodes.length === 0,
    productionRunId,
    organizationId,
    runType: input.runType,
    totalInputMassTenthGrams: totalInput,
    totalOutputMassTenthGrams: totalOutput,
    processLossMassTenthGrams: processLoss,
    destroyedByproductMassTenthGrams: destroyedByproduct,
    unaccountedVarianceTenthGrams: unaccountedVariance,
    absUnaccountedVarianceTenthGrams: absVariance,
    variancePercentageThousandths,
    variancePct: variancePercentageThousandths / 1000,
    variancePctString,
    qapVarianceThresholdBps,
    exceedsQapVarianceThreshold,
    moistureLossBps,
    moistureLossOutOfBand,
    requiresQapVarianceReview,
    allOutputsOnComplianceHold,
    qapSignOffValid,
    verifiedByQapUserId,
    qapVarianceReasonNote,
    boundaryKind: 'INTERNAL_QAP_POLICY',
    isStatutoryAllowance: false,
    blockingCodes,
    warnings,
  };
}

/**
 * Asserts that an M:N `ProductionRun` satisfies `RULE-CAN-001` tenth-gram
 * conservation and internal QAP policy review/sign-off rules.
 */
export function assertProductionRunFinalizable(
  input: ProductionRunFinalizationInput,
  options?: ProductionRunEvaluationOptions,
): ProductionRunFinalizationResult {
  const result = evaluateProductionRunFinalization(input, options);
  if (!result.allowed) {
    const primaryCode = result.blockingCodes[0] ?? 'QAP_VARIANCE_REVIEW_REQUIRED';
    throw new DomainRuleError(
      primaryCode,
      `ProductionRun "${result.productionRunId}" cannot finalize: ${result.blockingCodes.join(', ')}.`,
      {
        productionRunId: result.productionRunId,
        organizationId: result.organizationId,
        blockingCodes: result.blockingCodes,
        variancePctString: result.variancePctString,
        qapVarianceThresholdBps: result.qapVarianceThresholdBps,
      },
    );
  }
  return result;
}

export interface MicroProcessingLedgerEntry {
  readonly entryId: string;
  readonly organizationId?: string;
  readonly calendarYear?: number;
  readonly driedEquivalentMassTenthGrams: bigint;
  readonly isGrownOnSite: boolean;
  readonly isNonPlantNonSeed?: boolean;
}

export interface MicroProcessingAnnualCapInput {
  readonly organizationId: string;
  readonly calendarYear: number;
  readonly entries: readonly MicroProcessingLedgerEntry[];
  readonly incomingEntry?: MicroProcessingLedgerEntry | null;
}

export interface MicroProcessingAnnualCapOptions {
  readonly annualCapTenthGrams?: bigint;
}

export interface MicroProcessingAnnualCapResult {
  readonly allowed: boolean;
  readonly organizationId: string;
  readonly calendarYear: number;
  readonly annualCapTenthGrams: bigint;
  readonly onSiteGrownTenthGrams: bigint;
  readonly externalSourcedTenthGrams: bigint;
  readonly totalDriedEquivTenthGrams: bigint;
  readonly externalEntryCount: number;
  readonly s21_3ExemptionApplies: boolean;
  readonly remainingCapTenthGrams: bigint | null;
  readonly excessTenthGrams: bigint;
  readonly exceedsCap: boolean;
  readonly blockingCodes: readonly DomainRuleErrorCode[];
  readonly boundaryKind: ComplianceBoundaryKind;
}

/**
 * Evaluates annual Micro-Processing dried-equivalent output against the statutory
 * `2,400 kg/yr` cap (`SOR/2025-43` s. 21(2)) and automatic `s. 21(3)` unlimited
 * on-site exemption when 100% of non-plant/non-seed entries have `isGrownOnSite === true`.
 */
export function evaluateMicroProcessingAnnualCap(
  input: MicroProcessingAnnualCapInput,
  options?: MicroProcessingAnnualCapOptions,
): MicroProcessingAnnualCapResult {
  const organizationId = assertNonEmptyTrimmedString(
    input.organizationId,
    'INVALID_INPUT',
    'organizationId is required.',
  );

  if (
    typeof input.calendarYear !== 'number' ||
    !Number.isSafeInteger(input.calendarYear) ||
    input.calendarYear < 2000 ||
    input.calendarYear > 2100
  ) {
    throw new DomainRuleError(
      'INVALID_INPUT',
      `calendarYear must be a valid 4-digit integer year (got ${String(input.calendarYear)}).`,
      { calendarYear: input.calendarYear },
    );
  }

  const annualCapTenthGrams =
    options?.annualCapTenthGrams !== undefined
      ? assertPositiveBigInt(
          options.annualCapTenthGrams,
          'options.annualCapTenthGrams',
        )
      : STATUTORY_MICRO_PROCESSING_ANNUAL_CAP_TENTH_GRAMS;

  if (annualCapTenthGrams > STATUTORY_MICRO_PROCESSING_ANNUAL_CAP_TENTH_GRAMS) {
    throw new DomainRuleError(
      'INVALID_BIGINT_MASS',
      `options.annualCapTenthGrams (${annualCapTenthGrams.toString()}) cannot exceed statutory 2,400 kg ceiling (${STATUTORY_MICRO_PROCESSING_ANNUAL_CAP_TENTH_GRAMS.toString()} tenth-grams).`,
      {
        annualCapTenthGrams: annualCapTenthGrams.toString(),
        statutoryCapTenthGrams:
          STATUTORY_MICRO_PROCESSING_ANNUAL_CAP_TENTH_GRAMS.toString(),
      },
    );
  }

  const allEntries: MicroProcessingLedgerEntry[] = [...input.entries];
  if (input.incomingEntry) {
    allEntries.push(input.incomingEntry);
  }

  const seenEntryIds = new Set<string>();
  const relevantEntries: MicroProcessingLedgerEntry[] = [];

  for (let i = 0; i < allEntries.length; i += 1) {
    const entry = allEntries[i]!;
    const entryId = assertNonEmptyTrimmedString(
      entry.entryId,
      'INVALID_INPUT',
      `entries[${i}].entryId is required.`,
    );
    if (seenEntryIds.has(entryId)) {
      throw new DomainRuleError(
        'DUPLICATE_ENTITY_ID',
        `Duplicate micro-processing entryId "${entryId}".`,
        { entryId },
      );
    }
    seenEntryIds.add(entryId);

    if (entry.organizationId !== undefined && entry.organizationId !== organizationId) {
      throw new DomainRuleError(
        'ORGANIZATION_MISMATCH',
        `Micro-processing entry "${entryId}" belongs to "${entry.organizationId}", expected "${organizationId}".`,
        { entryId, entryOrganizationId: entry.organizationId, organizationId },
      );
    }

    if (
      entry.calendarYear !== undefined &&
      entry.calendarYear !== input.calendarYear
    ) {
      throw new DomainRuleError(
        'INVALID_INPUT',
        `Micro-processing entry "${entryId}" belongs to calendarYear ${entry.calendarYear}, expected ${input.calendarYear}.`,
        {
          entryId,
          entryCalendarYear: entry.calendarYear,
          calendarYear: input.calendarYear,
        },
      );
    }

    assertNonNegativeBigInt(
      entry.driedEquivalentMassTenthGrams,
      `entries[${entryId}].driedEquivalentMassTenthGrams`,
    );

    if (entry.isNonPlantNonSeed !== false) {
      relevantEntries.push(entry);
    }
  }

  let onSiteGrownTenthGrams = 0n;
  let externalSourcedTenthGrams = 0n;
  let externalEntryCount = 0;

  for (const entry of relevantEntries) {
    if (entry.isGrownOnSite === true) {
      onSiteGrownTenthGrams += entry.driedEquivalentMassTenthGrams;
    } else {
      externalSourcedTenthGrams += entry.driedEquivalentMassTenthGrams;
      externalEntryCount += 1;
    }
  }

  const s21_3ExemptionApplies = relevantEntries.every(
    (entry) => entry.isGrownOnSite === true,
  );
  const totalDriedEquivTenthGrams =
    onSiteGrownTenthGrams + externalSourcedTenthGrams;

  const exceedsCap =
    !s21_3ExemptionApplies && totalDriedEquivTenthGrams > annualCapTenthGrams;

  const remainingCapTenthGrams = s21_3ExemptionApplies
    ? null
    : totalDriedEquivTenthGrams > annualCapTenthGrams
      ? 0n
      : annualCapTenthGrams - totalDriedEquivTenthGrams;

  const excessTenthGrams = exceedsCap
    ? totalDriedEquivTenthGrams - annualCapTenthGrams
    : 0n;

  const blockingCodes: DomainRuleErrorCode[] = exceedsCap
    ? ['MICRO_PROCESSING_ANNUAL_CAP_EXCEEDED']
    : [];

  return {
    allowed: !exceedsCap,
    organizationId,
    calendarYear: input.calendarYear,
    annualCapTenthGrams,
    onSiteGrownTenthGrams,
    externalSourcedTenthGrams,
    totalDriedEquivTenthGrams,
    externalEntryCount,
    s21_3ExemptionApplies,
    remainingCapTenthGrams,
    excessTenthGrams,
    exceedsCap,
    blockingCodes,
    boundaryKind: 'STATUTORY_HEALTH_CANADA_SOR_2025_43',
  };
}

/**
 * Asserts that annual micro-processing volume is within `SOR/2025-43` s. 21(2)
 * (`2,400 kg/yr`) unless exempt under `s. 21(3)` (`100%` on-site grown).
 */
export function assertMicroProcessingWithinCap(
  input: MicroProcessingAnnualCapInput,
  options?: MicroProcessingAnnualCapOptions,
): MicroProcessingAnnualCapResult {
  const result = evaluateMicroProcessingAnnualCap(input, options);
  if (result.exceedsCap) {
    throw new DomainRuleError(
      'MICRO_PROCESSING_ANNUAL_CAP_EXCEEDED',
      `Annual micro-processing volume (${result.totalDriedEquivTenthGrams.toString()} tenth-grams) exceeds cap (${result.annualCapTenthGrams.toString()} tenth-grams) without s. 21(3) 100% on-site exemption.`,
      {
        organizationId: result.organizationId,
        calendarYear: result.calendarYear,
        totalDriedEquivTenthGrams: result.totalDriedEquivTenthGrams.toString(),
        annualCapTenthGrams: result.annualCapTenthGrams.toString(),
        excessTenthGrams: result.excessTenthGrams.toString(),
        externalEntryCount: result.externalEntryCount,
      },
    );
  }
  return result;
}
